// JS Automatic QuoteBot — WhatsApp bridge (Baileys, linked device).
// It does ONE job: watch the group and forward plain-text events to the Flask app, and post PDFs to the
// group when Flask asks. No quote logic here. Attachments are dropped (never downloaded or forwarded).
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import { toNum, digits, unwrap, textOf, senderInfo, updateToEvent, buildSendPayload, ContactBook } from './events.js';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import crypto from 'node:crypto';
import http from 'node:http';

const groupNameCache = new Map();

async function getGroupName(remoteJid) {
  if (!remoteJid || !remoteJid.endsWith('@g.us')) return '';
  if (groupNameCache.has(remoteJid)) return groupNameCache.get(remoteJid);
  try {
    const metadata = await sock.groupMetadata(remoteJid);
    const name = metadata?.subject || '';
    if (name) groupNameCache.set(remoteJid, name);
    return name;
  } catch (e) {
    return '';
  }
}

const {
  FLASK_URL = '',            // e.g. https://your-flask-service.up.railway.app
  BRIDGE_SECRET = '',        // same value as in the Flask service
  WHATSAPP_GROUP_ID = '',    // e.g. 120363012345678901@g.us  (leave empty on the first run to list groups)
  AUTH_DIR = '/data/auth',   // Railway volume mount: keeps the login across restarts (no new QR each time)
  PORT = '3000',
  QR_KEY = '',               // TEMPORARY: while set, https://<bridge-domain>/qr?key=<QR_KEY> shows the QR as a real image
  PAIRING_PHONE = '',        // OPTIONAL: number with country code, digits only (e.g. 919876543210) -> prints an 8-character
                             // pairing code to type into WhatsApp (Linked devices > Link with phone number instead)
} = process.env;

const DEBUG = process.env.DEBUG_MESSAGES === '1';   // temporary: logs where each incoming message came from (never its text)
const log = pino({ level: 'warn' });
const say = (...a) => console.log(new Date().toISOString(), ...a);
let sock = null;
let connected = false;
let startingPromise = null;
let reconnectTimer = null;
let lastKnownVersion = null;
const book = new ContactBook();                 // saved contact names, kept on the volume so a restart does not lose them
const CONTACTS_FILE = path.join(path.dirname(AUTH_DIR), 'contacts.json');
try { book.load(JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'))); say('contacts loaded:', book.size); } catch { /* first run */ }
let saveTimer = null;
function ingestContacts(list) {
  const n = book.ingest(list);
  say('contacts event:', (list || []).length, 'entries,', n, 'with a saved name; total known:', book.size);
  if (!n) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { fs.mkdirSync(path.dirname(CONTACTS_FILE), { recursive: true }); fs.writeFileSync(CONTACTS_FILE, JSON.stringify(book)); } catch (e) { say('could not save contacts:', e.message); } }, 5000);
}
let lastQr = null;           // newest QR text, served at /qr while linking
let pairingRequested = false;


async function post(path, body) {
  if (!FLASK_URL || !BRIDGE_SECRET) { say('FLASK_URL / BRIDGE_SECRET not set'); return false; }
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(FLASK_URL.replace(/\/$/, '') + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bridge-Secret': BRIDGE_SECRET },
        body: JSON.stringify(body || {}),
      });
      if (r.ok) return true;
      say('Flask answered', r.status, 'for', path);
    } catch (e) { say('post failed:', e.message); }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage',
  'ptvMessage', 'contactMessage', 'locationMessage', 'liveLocationMessage', 'pollCreationMessage'];

async function handleUpsert({ messages, type }) {
  if (DEBUG) say('upsert type=' + type, 'count=' + messages.length);
  if (type !== 'notify' && type !== 'append') return;               // ignore history sync
  for (const msg of messages) {
    try {
      const key = msg.key || {};
      if (DEBUG) say('msg', 'jid=' + key.remoteJid, 'fromMe=' + key.fromMe, 'hasMessage=' + !!msg.message,
        'kinds=' + Object.keys(msg.message || {}).join('|'), 'stub=' + (msg.messageStubType ?? '-'),
        'matchesGroup=' + (key.remoteJid === WHATSAPP_GROUP_ID));
      if (!msg.message || key.fromMe || key.remoteJid !== WHATSAPP_GROUP_ID) continue;   // only our group, never ourselves

      const rawMsg = msg.message;
      const pm = rawMsg.protocolMessage || unwrap(rawMsg).protocolMessage;
      const senderJid = key.participant || '';
      const base = { ...senderInfo(key, msg.pushName), contact_name: book.lookup(senderJid, key.participantAlt) };
      const groupName = await getGroupName(key.remoteJid);

      if (pm) {                                                     // delete / edit of an earlier message
        const t = pm.type;
        const target = pm.key?.id;
        if (!target) continue;
        if (t === 0 || t === 'REVOKE') {
          say('forwarding delete (protocolMessage) of message', target);
          post('/incoming', {
            event: 'delete', id: target, ts: toNum(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
            group_id: key.remoteJid,
            group_name: groupName,
            ...base,
          });
        } else if (t === 14 || t === 'MESSAGE_EDIT' || pm.editedMessage) {
          const editedInner = unwrap(pm.editedMessage?.message || pm.editedMessage || {});
          const editedText = textOf(editedInner);
          if (editedText.trim()) {
            say('forwarding edit (protocolMessage) of message', target);
            post('/incoming', {
              event: 'edit', id: target, text: editedText,
              ts: toNum(pm.timestampMs ? Number(pm.timestampMs) / 1000 : msg.messageTimestamp) || Math.floor(Date.now() / 1000),
              group_id: key.remoteJid,
              group_name: groupName,
              ...base,
            });
          }
        }
        continue;
      }

      const topEdited = rawMsg.editedMessage?.message || rawMsg.editedMessage;
      if (topEdited) {
        const inner = unwrap(topEdited);
        const editedText = textOf(inner);
        if (editedText.trim()) {
          say('forwarding edit (editedMessage) of message', key.id);
          post('/incoming', {
            event: 'edit', id: key.id, text: editedText,
            ts: toNum(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
            group_id: key.remoteJid,
            group_name: groupName,
            ...base,
          });
        }
        continue;
      }

      if (type !== 'notify') continue;

      const m = unwrap(rawMsg);
      if (m.reactionMessage) continue;
      if (MEDIA_KEYS.some((k) => m[k])) continue;                   // attachments: dropped here, never forwarded

      const ctx = m.extendedTextMessage?.contextInfo || {};
      const text = textOf(m);
      if (!text.trim()) continue;
      
      // Standard message forward
      post('/incoming', {
        event: 'message', id: key.id, text, ts: toNum(msg.messageTimestamp) || Math.floor(Date.now() / 1000),
        is_forwarded: !!ctx.isForwarded,
        is_reply: !!ctx.quotedMessage || (ctx.mentionedJid || []).length > 0,
        group_id: key.remoteJid,
        group_name: groupName,
        ...base,
      });

      if (process.env.LOG_SENDERS === '1') say('sender:', base.sender, '| jid:', senderJid, '| alt:', key.participantAlt || '-');
    } catch (e) { say('message handling error:', e.message); }
  }
}

// Edits and deletes of earlier messages arrive here (not in messages.upsert) in Baileys 7.
async function handleUpdates(updates) {
  for (const upd of updates) {
    try {
      if (DEBUG) say('update', 'jid=' + upd?.key?.remoteJid, 'id=' + upd?.key?.id, 'keys=' + Object.keys(upd?.update || {}).join('|'),
        'stub=' + (upd?.update?.messageStubType ?? '-'));
      const ev = updateToEvent(upd, WHATSAPP_GROUP_ID, Math.floor(Date.now() / 1000));
      if (ev) {
        ev.contact_name = book.lookup(ev.sender_jid, upd.key?.participantAlt);
        ev.group_id = upd.key.remoteJid;
        ev.group_name = await getGroupName(upd.key.remoteJid);
        say('forwarding', ev.event, 'of message', ev.id);
        post('/incoming', ev);
      }
    } catch (e) { say('update handling error:', e.message); }
  }
}

async function listGroups() {
  try {
    const groups = await sock.groupFetchAllParticipating();
    say('--- Groups this number is in (copy the id of yours into WHATSAPP_GROUP_ID) ---');
    for (const g of Object.values(groups)) say(`${g.id}   ${g.subject}   (${g.participants?.length} members)`);
    say('-----------------------------------------------------------------------------');
  } catch (e) { say('could not list groups:', e.message); }
}

async function resolveWaVersion() {
  let fallback = lastKnownVersion;
  for (const fn of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    if (typeof fn !== 'function') continue;
    try {
      const res = await fn({});
      if (res?.version && res.isLatest !== false) {
        lastKnownVersion = res.version;
        return res.version;
      }
      if (res?.version && !fallback) {
        fallback = res.version;
      }
    } catch { /* try next */ }
  }
  return fallback;
}

function scheduleReconnect(delayMs) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start().catch((e) => say('restart failed', e.message));
  }, delayMs);
}

async function start() {
  if (startingPromise) return startingPromise;
  startingPromise = (async () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sock) {
      try { sock.ev.removeAllListeners?.(); } catch { /* ignore */ }
      try { sock.end?.(); } catch { /* ignore */ }
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await resolveWaVersion();
    const currentSock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: log,
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    sock = currentSock;

    currentSock.ev.on('creds.update', saveCreds);
    currentSock.ev.on('messages.upsert', handleUpsert);
    currentSock.ev.on('messages.update', handleUpdates);
    currentSock.ev.on('contacts.upsert', ingestContacts);
    currentSock.ev.on('contacts.update', ingestContacts);
    currentSock.ev.on('messaging-history.set', ({ contacts }) => ingestContacts(contacts));
    currentSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (currentSock !== sock) return;
      if (qr) {
        lastQr = qr;
        if (QR_KEY) say('QR ready: open  <this-bridge-domain>/qr?key=<your QR_KEY>  in a browser and scan the image.');
        else say('QR ready, but QR_KEY is not set, so no /qr page. Set QR_KEY (any long random value) or use PAIRING_PHONE.');
        if (PAIRING_PHONE && !pairingRequested && !currentSock.authState.creds.registered) {
          pairingRequested = true;
          try {
            const code = await currentSock.requestPairingCode(PAIRING_PHONE.replace(/\D/g, ''));
            say('PAIRING CODE:', code, ' -> WhatsApp > Linked devices > Link a device > "Link with phone number instead"');
          } catch (e) { pairingRequested = false; say('could not get a pairing code:', e.message); }
        }
      }
      if (connection === 'open') {
        connected = true; lastQr = null; say('WhatsApp connected');
        if (process.env.RESYNC_CONTACTS) {                          // one-time: fetch the saved contact names from the phone
          const hard = process.env.RESYNC_CONTACTS === 'hard';
          try {
            if (hard) {
              await currentSock.authState.keys.set({ 'app-state-sync-version': { critical_unblock_low: null } });
              say('contact sync position cleared (you stay linked); asking WhatsApp for the full address book');
            }
            await currentSock.resyncAppState(['critical_unblock_low'], true);
          } catch (e) { say('contact resync failed:', e.message); }
          setTimeout(() => say('saved contact names known:', book.size), 45000);
        }
        if (!WHATSAPP_GROUP_ID) await listGroups();
        else say('Watching group', WHATSAPP_GROUP_ID);
      }
      if (connection === 'close') {
        connected = false;
        pairingRequested = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const detail = lastDisconnect?.error?.output?.payload || lastDisconnect?.error?.message || '';
        say('WhatsApp connection closed, code', code, detail ? JSON.stringify(detail) : '');
        if (code === DisconnectReason.loggedOut) {
          say('LOGGED OUT. Delete the auth folder (' + AUTH_DIR + ') and restart to scan a new QR. Not reconnecting.');
        } else {
          scheduleReconnect(code === 405 ? 8000 : 3000);
        }
      }
    });
  })().finally(() => {
    startingPromise = null;
  });
  return startingPromise;
}

// ── heartbeat: tells Flask the bridge is alive and connected ──
setInterval(() => { if (connected) post('/heartbeat', {}); }, 60 * 1000);

// ── /send: Flask asks us to post a PDF to the group (one at a time, small random delay) ──
let sendChain = Promise.resolve();
function queueSendToTarget(targetGroup, job) {
  const run = sendChain.then(async () => {
    await new Promise((r) => setTimeout(r, 2000 + Math.random() * 4000));   // never in bursts
    await sock.sendMessage(targetGroup, buildSendPayload(job));
  });
  sendChain = run.catch(() => {});
  return run;
}

http.createServer((req, res) => {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, connected });
  if (req.method === 'GET' && req.url.startsWith('/qr')) {
    const key = new URL(req.url, 'http://x').searchParams.get('key') || '';
    const a = Buffer.from(key), b = Buffer.from(QR_KEY);
    if (!QR_KEY || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return reply(403, { error: 'forbidden' });
    const page = (inner) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="10">' +
      '<body style="font-family:system-ui;text-align:center;padding:16px">' + inner + '</body>'); };
    if (connected) return page('<h2>WhatsApp is connected. No QR needed.</h2><p>Remove the QR_KEY variable now.</p>');
    if (!lastQr) return page('<h2>Waiting for a QR code...</h2><p>This page refreshes by itself.</p>');
    QRCode.toString(lastQr, { type: 'svg', margin: 3, width: 360 }).then((svg) =>
      page('<h3>WhatsApp Business &gt; Linked devices &gt; Link a device</h3>' + svg +
           '<p>A new code appears every ~20 seconds; this page refreshes by itself. Do not share this page.</p>'));
    return undefined;
  }
  if (req.method === 'POST' && req.url === '/send') {
    if (!BRIDGE_SECRET || req.headers['x-bridge-secret'] !== BRIDGE_SECRET) return reply(403, { error: 'forbidden' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 30e6) req.destroy(); });
    req.on('end', async () => {
      try { 
        const data = JSON.parse(body);
        // Use target group from job payload if provided, otherwise fall back to container's WHATSAPP_GROUP_ID
        const targetGroup = data.group_id || WHATSAPP_GROUP_ID;
        if (!connected || !targetGroup) return reply(503, { error: 'not connected or no group id' });
        
        await queueSendToTarget(targetGroup, data); 
        reply(200, { sent: true }); 
      }
      catch (e) { say('send failed:', e.message); reply(500, { error: e.message }); }
    });
    return undefined;
  }
  return reply(404, { error: 'not found' });
}).listen(Number(PORT), () => say('bridge listening on', PORT));

process.on('unhandledRejection', (e) => say('unhandledRejection', e?.message || e));
start().catch((e) => { say('fatal start error', e); process.exit(1); });
