const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    downloadMediaMessage,
    generateWAMessageFromContent,
    proto,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const P = require('pino');
const path = require('path');
const fs = require('fs');
const { exec, spawn } = require('child_process');

// Hide the noisy "Closing session" dumps from the encryption library.
const originalInfo = console.info;
const originalLog = console.log;
const originalWarn = console.warn;
const isNoise = (args) =>
    typeof args[0] === 'string' &&
    (args[0].startsWith('Closing session') ||
     args[0].startsWith('Opening session') ||
     args[0].startsWith('Removing old closed session') ||
     args[0].startsWith('Closing open session') ||
     args[0].startsWith('Migrating session'));
console.info = (...a) => { if (!isNoise(a)) originalInfo(...a); };
console.warn = (...a) => { if (!isNoise(a)) originalWarn(...a); };
console.log = (...a) => { if (!isNoise(a)) originalLog(...a); };
// libsignal prints this directly to stderr on every recovered session.
// It is informational noise, not a failure, and floods PM2 error logs.
const originalError = console.error;
const STDERR_NOISE = /^(Decrypted message with closed session|Failed to decrypt message with any known session|Session error:)/;
console.error = (...a) => {
    if (typeof a[0] === 'string' && STDERR_NOISE.test(a[0])) return;
    originalError(...a);
};

// Baileys logs transient decryption noise (Bad MAC / closed session) at
// warn/error level. On busy companions this floods the PM2 error log and
// wastes CPU. Filter only those known messages; everything else is logged.
const baileysLog = P({ level: 'warn' });
const BAILEYS_NOISE = /Bad MAC|closed session|Session error|failed to decrypt message|No session found to decrypt message|transaction failed, rolling back/i;
function baileysLogger() {
    const relay = (level) => (...args) => {
        const text = args.map(a => typeof a === 'string' ? a : (a && a.message) || '').join(' ');
        if (!BAILEYS_NOISE.test(text)) baileysLog[level](...args);
    };
    return {
        level: 'warn',
        info: relay('info'),
        warn: relay('warn'),
        error: relay('error'),
        debug: relay('debug'),
        trace: relay('trace'),
        fatal: relay('fatal'),
        child: () => baileysLogger()
    };
}

const sentStore = new Map(); // remembers sent messages so WhatsApp retries can be answered
const NAME = process.argv[2];
if (!NAME || !/^[A-Za-z0-9_-]+$/.test(NAME)) {
    console.error('Usage: node bot.js <client-name>');
    process.exit(1);
}
const TAG = `[${NAME}]`;
const AUTH_DIR = path.join(__dirname, 'clients', NAME);
const ANDROID_CLASS = fs.existsSync(path.join(AUTH_DIR, 'android-class'));
// Android tablet-class companion identity, matching login.js.
const ANDROID_BROWSER = ['CESKODE', 'Android', '14.0.0'];
const DATA_DIR = path.join(__dirname, 'data', NAME);
const EXPIRY_FILE = path.join(__dirname, 'expiry', NAME);
fs.mkdirSync(DATA_DIR, { recursive: true });

// Additive bridge to the customer app store. Off unless this client is listed
// in CESKODE-CONNECT/capture-clients.json. Kill switch: CESKODE_MOBILE_CAPTURE=0.
let mobileCapture = null;
try {
    if (NAME !== 'verifier') {
        mobileCapture = require('./mobile-capture.js').createCapture(NAME, { authDir: AUTH_DIR });
    }
    if (mobileCapture) console.log(`${TAG} Customer-app capture enabled (client #${mobileCapture.clientId})`);
} catch (e) {
    console.error(`${TAG} Customer-app capture unavailable: ${e?.message || e}`);
}

// ---------- Time settings ----------
const TZ = 'Africa/Nairobi';
const SUMMARY_HOUR = 8; // daily summary at 8am in the timezone above
const dayKey = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD
const hourNow = () =>
    Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date())) % 24;

function cleanClientText(value) {
    return String(value == null ? '' : value)
        .replace(/[\r\n\u2028\u2029]+/g, ' ')
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 2000);
}

// ---------- Saved settings and stats ----------
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

function loadJson(file, fallback) {
    try { return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch { return { ...fallback }; }
}
function saveJson(file, data) {
    try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); }
    catch (e) { console.error(`${TAG} Could not save ${path.basename(file)}: ${e.message}`); }
}

const settings = loadJson(SETTINGS_FILE, { enabled: true, reactions: 3, dailyCap: 0, blocked: [] });
const stats = loadJson(STATS_FILE, { days: {}, lastSummary: '' });
const saveSettings = () => saveJson(SETTINGS_FILE, settings);
const saveStats = () => saveJson(STATS_FILE, stats);

// !vacation <days> disables reactions and stores vacationUntil. Resume on our
// own when that time passes, including after a bot restart.
function checkVacationResume() {
    try {
        const until = Number(settings.vacationUntil);
        if (!until || Date.now() < until) return;
        settings.vacationUntil = null;
        settings.enabled = true;
        saveSettings();
        console.log(`${TAG} Vacation ended; reactions resumed.`);
    } catch (err) {
        console.error(`${TAG} Vacation resume failed: ${err?.message || err}`);
    }
}
checkVacationResume();
setInterval(checkVacationResume, 60 * 1000);

function getDay(key) {
    if (!stats.days[key]) {
        stats.days[key] = { seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
        // keep only the last 35 days
        for (const k of Object.keys(stats.days).sort().slice(0, -35)) delete stats.days[k];
    }
    return stats.days[key];
}
function bump(field, n = 1) {
    getDay(dayKey())[field] += n;
    stats.period = stats.period || { since: new Date().toISOString(), seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
    stats.period[field] = (stats.period[field] || 0) + n;
    saveStats();
}

// ---------- Bot constants ----------
const MORPH_DELAY = 4000;
// The !delay command and the app setting are validated to 2-15 seconds.
function reactionDelayMs() {
    const n = Number(settings.delay);
    return (Number.isFinite(n) && n >= 2 && n <= 15 ? n : MORPH_DELAY / 1000) * 1000;
}
const MAX_STATUS_AGE_SEC = 90;   // never react to a status older than 5 minutes
const MAX_QUEUE = 100;                // if more are waiting, the oldest are dropped
const BOT_LAUNCH_TIME = Math.floor(Date.now() / 1000);
const EMOJIS = ['🌹', '🥰', '😘', '😍', '💖'];
const INVISIBLE_SPACER = "\u2800\u2800\u2800\u2800\u2800\u2800\u2800\u2800\u2800";
const CASUAL_GREETINGS = [
    "Keep smiling 😊", "Keep winning 🏆", "Feel loved 💖", "You're special 🥰",
    "Keep shining ✨", "You got this 💪", "Stay awesome 😎", "Keep glowing 🌸",
    "Good vibes 💕", "You matter ❤️", "Stay golden 🌟", "Big smiles 😄",
    "More wins 🙌", "Stay amazing 😘"
];
const FINAL_WISHES = [
    "Stay blessed 💖", "Keep winning 🏆", "Shine always ✨", "Stay lovely 🥰",
    "More joy 🌸", "Sweet vibes 💕", "You're amazing ❤️", "Keep glowing 🌹"
];
const pickRandom = items => items[Math.floor(Math.random() * items.length)];

let reconnectTimer = null;
let starting = false;
let sock = null;
let connectedSince = false;
let startedAt = Date.now();
const MAX_CONCURRENT_STATUSES = 20;
const pendingStatuses = [];
let activeStatuses = 0;
const queuedStatusIds = new Set();
let echoIgnored = 0;
setInterval(() => {
    if (echoIgnored > 0) { console.log(`${TAG} Ignored ${echoIgnored} echo/own message(s) in the last minute`); echoIgnored = 0; }
}, 60000);
const MAX_ARRIVAL_AGE_SEC = 60;   // ignore any status older than 2 minutes when it arrives
const SEEN_FILE = path.join(DATA_DIR, 'seen.json');
let seenIds = new Set();
try { seenIds = new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'))); } catch {}
const saveSeen = () => {
    try {
        const keep = [...seenIds].slice(-3000);
        seenIds = new Set(keep);   // trim in memory too, not just on disk
        fs.writeFileSync(SEEN_FILE, JSON.stringify(keep));
    } catch {}
};
setInterval(saveSeen, 30000);
let oldIgnored = 0;
setInterval(() => {
    if (oldIgnored > 0) { console.log(`${TAG} Ignored ${oldIgnored} old status(es) in the last minute`); oldIgnored = 0; }
}, 60000);
const CONTACT_COOLDOWN_MIN = 0;
const lastReactAt = new Map();
const seenCommandIds = new Set();

let lastActivity = Date.now();
const WATCHDOG_LIMIT = 2 * 60 * 60 * 1000; // 2 hours

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// One WhatsApp send at a time, at least 1.2s apart. Prevents 429 rate limits.
let nextSendAt = 0;
function throttled(fn) {
    const now = Date.now();
    const startAt = Math.max(now, nextSendAt);
    nextSendAt = startAt + 120;   // sends start 120ms apart, they don't wait for each other to finish
    return wait(startAt - now).then(fn);
}
const withTimeout = (promise, ms = 30000) =>
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
    ]);

// "254712345678:12@s.whatsapp.net" -> "254712345678"
const bare = jid => String(jid || '').split('@')[0].split(':')[0];

// status@broadcast reactions need a user-level JID in statusJidList.
// WhatsApp 7 often gives msg.key.participant as an opaque LID with a device
// suffix (e.g. "123:30@lid"). Passing that to Baileys makes it run a USync
// lookup for a device JID, which either times out or gets smax-invalid (479),
// delaying the reaction by minutes. Prefer the explicit PN key, then canonicalise
// through the same LID map the customer-app capture uses.
function statusRecipientJid(key) {
    if (!key) return '';
    const raw = key.participantPn || key.senderPn || key.participantAlt ||
        key.participant || key.remoteJidAlt || '';
    if (!raw) return '';
    let jid = String(raw);
    if (mobileCapture && typeof mobileCapture.resolveJid === 'function') {
        try { jid = mobileCapture.resolveJid(jid) || jid; } catch (e) { }
    }
    const at = jid.indexOf('@');
    const domain = at >= 0 ? jid.slice(at + 1).toLowerCase() : '';
    const user = bare(jid);
    if (!/^\d{7,15}$/.test(user)) return '';
    if (domain === 'lid' || domain === 'hosted.lid') return user + '@lid';
    return user + '@s.whatsapp.net';
}


// ---------- Helpers for messages to the owner ----------
function selfJid() {
    return `${bare(sock.user.id)}@s.whatsapp.net`;
}
function isSelfChat(remoteJid) {
    const mine = [sock.user?.id, sock.user?.lid].filter(Boolean).map(bare);
    return mine.includes(bare(remoteJid));
}
let replyChain = Promise.resolve();
let dashReplyCapture = null;
async function reply(text) {
    if (dashReplyCapture) {
        dashReplyCapture.push(String(text));
        return;
    }
    const run = replyChain.then(() => withTimeout(sock.sendMessage(selfJid(), { text })));
    replyChain = run.catch(() => {}).then(() => wait(1500));
    return run;
}

// Real WhatsApp buttons. Baileys v7 no longer exposes a `buttons` shortcut,
// so the proto message is built directly and relayed.
async function sendButtons(text, buttons, footer) {
    const jid = selfJid();
    const msg = generateWAMessageFromContent(jid, {
        buttonsMessage: {
            text: String(text),
            footerText: footer || 'CESKODE',
            headerType: 1,
            buttons: buttons.map(b => ({
                buttonId: String(b.id),
                buttonText: { displayText: String(b.text) },
                type: 1
            }))
        }
    }, {});
    const run = replyChain.then(() =>
        withTimeout(sock.relayMessage(jid, msg.message, { messageId: msg.key.id }), 20000));
    replyChain = run.catch(() => {}).then(() => wait(1500));
    return run;
}

// ---------- Free trial state ----------
const TRIAL_FILE = path.join(DATA_DIR, 'trial.json');
const UI_QUEUE_FILE = path.join(DATA_DIR, 'ui-queue.json');
const DASH_DB = '/app/dashboard/dashboard.db';

function readClientPhone(name) {
    try {
        const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'clients', name, 'creds.json'), 'utf8'));
        return String((c.me && c.me.id) || '').split(':')[0].split('@')[0];
    } catch { return ''; }
}

function normalizeTrial(t) {
    if (!t || typeof t !== 'object') return { status: 'none' };
    if (!t.status) {
        return Number(t.until) > Date.now()
            ? { ...t, status: 'active' }
            : { ...t, status: 'used' };
    }
    if (t.status === 'active' && !(Number(t.until) > Date.now())) {
        return { ...t, status: 'used' };
    }
    return t;
}

function readTrialFor(name) {
    try {
        return normalizeTrial(JSON.parse(
            fs.readFileSync(path.join(__dirname, 'data', name, 'trial.json'), 'utf8')
        ));
    } catch { return { status: 'none' }; }
}

function readTrial() {
    return readTrialFor(NAME);
}

function writeTrial(t) {
    fs.writeFileSync(TRIAL_FILE, JSON.stringify(t, null, 2) + '\n');
    if (typeof planCash !== 'undefined' && planCash) planCash.at = 0;
}

function basePlanFor(name) {
    try { return fs.readFileSync(path.join(__dirname, 'plans', name), 'utf8').trim() || 'basic'; }
    catch { return 'basic'; }
}

let suspensionCache = { name: null, at: 0, value: false };
function isSuspended(name) {
    if (suspensionCache.name === name && Date.now() - suspensionCache.at < 15000) {
        return suspensionCache.value;
    }
    let value = false;
    try {
        const Database = require('/app/node_modules/better-sqlite3');
        const db = new Database(DASH_DB, { readonly: true });
        const row = db.prepare('SELECT suspended FROM clients_auth WHERE client_name = ?').get(name);
        db.close();
        value = !!row && Number(row.suspended) === 1;
    } catch {}
    suspensionCache = { name, at: Date.now(), value };
    return value;
}

function nextBillingDate(name) {
    const today = dayKey();
    let base = today;
    try {
        const current = String(fs.readFileSync(path.join(__dirname, 'expiry', name), 'utf8')).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(current) && current > today) base = current;
    } catch {}
    return new Date(new Date(base + 'T00:00:00Z').getTime() + 30 * 86400000)
        .toISOString().slice(0, 10);
}

function phoneTrialUsed(phone) {
    if (!phone) return false;
    try {
        const Database = require('/app/node_modules/better-sqlite3');
        const db = new Database(DASH_DB, { readonly: true });
        const row = db.prepare('SELECT * FROM trial_used WHERE phone = ?').get(phone);
        db.close();
        return !!row && !row.admin_override;
    } catch { return false; }
}

function trialStatusFor(name) {
    const t = readTrialFor(name);
    if (t.status === 'active') {
        const until = new Date(Number(t.until)).toLocaleDateString('en-GB', { timeZone: TZ });
        return `Free trial: ACTIVE until ${until}.`;
    }
    if (t.status === 'available') {
        return `Free trial: AVAILABLE (${Number(t.days) || 2} days). Send !trial or tap Use free trial to start it.`;
    }
    if (t.status === 'used' || phoneTrialUsed(readClientPhone(name))) {
        return 'Free trial: already used on this number.';
    }
    return 'Free trial: available for this number. Send !trial to use it.';
}

function trialStatusText() {
    return trialStatusFor(NAME);
}

async function sendImage(caption, imageBase64) {
    const jid = selfJid();
    const image = Buffer.from(String(imageBase64 || ''), 'base64');
    const run = replyChain.then(() =>
        withTimeout(sock.sendMessage(jid, { image, caption: String(caption || '') }), 20000));
    replyChain = run.catch(() => {}).then(() => wait(1500));
    return run;
}

function offerTrial(days, source) {
    const t = readTrial();
    if (t.status === 'active') return { ok: false, reason: 'active' };
    let base = 'basic';
    try { base = fs.readFileSync(path.join(__dirname, 'plans', NAME), 'utf8').trim() || 'basic'; } catch {}
    writeTrial({
        status: 'available',
        days: Math.max(1, Math.min(30, Number(days) || 2)),
        offeredAt: Date.now(),
        offerExpiresAt: Date.now() + 24 * 60 * 60 * 1000,
        source: source || 'admin',
        basePlan: t.basePlan || base
    });
    return { ok: true };
}

function activateTrial() {
    const t = readTrial();
    if (t.status !== 'available') return { ok: false, reason: t.status };
    if (t.offerExpiresAt && Date.now() > Number(t.offerExpiresAt)) {
        return { ok: false, reason: 'expired' };
    }
    const days = Math.max(1, Math.min(30, Number(t.days) || 2));
    const until = Date.now() + days * 86400000;
    writeTrial({
        status: 'active',
        days,
        until,
        started: Date.now(),
        offeredAt: t.offeredAt,
        offerExpiresAt: t.offerExpiresAt,
        source: t.source,
        basePlan: t.basePlan || basePlanFor(NAME)
    });
    // Keep the plan alive for the whole trial window.
    try { fs.writeFileSync(EXPIRY_FILE, new Date(until + 86400000).toISOString().slice(0, 10)); } catch {}
    const phone = readClientPhone(NAME);
    if (phone) {
        try {
            const Database = require('/app/node_modules/better-sqlite3');
            const db = new Database(DASH_DB);
            db.prepare('INSERT OR REPLACE INTO trial_used (phone, used_at, admin_override) VALUES (?, ?, 0)')
                .run(phone, new Date().toISOString());
            db.close();
        } catch {}
    }
    return { ok: true, until };
}

function queueUI(name, job) {
    try {
        const p = path.join(__dirname, 'data', name, 'ui-queue.json');
        fs.mkdirSync(path.dirname(p), { recursive: true });
        let arr = [];
        try {
            const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (Array.isArray(parsed)) arr = parsed;
        } catch {}
        arr.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), ...job });
        fs.writeFileSync(p, JSON.stringify(arr));
    } catch (e) {
        console.error(`${TAG} Could not queue UI job: ${e.message}`);
    }
}

let expiryCache = { at: 0, value: null };

// Fail closed. A missing or malformed expiry file used to mean "no limit";
// it now means service is suspended until an administrator sets a real date.
function expiryState() {
    const now = Date.now();
    if (expiryCache.value && now - expiryCache.at < 10000) return expiryCache.value;
    let exp = '';
    try { exp = fs.readFileSync(EXPIRY_FILE, 'utf8').trim(); } catch (e) { }
    let value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
        value = { ok: false, expired: true, left: -1, raw: exp || 'none' };
    } else {
        const left = Math.round((new Date(exp) - new Date(dayKey())) / 86400000);
        value = { ok: true, expired: left < 0, left, raw: exp };
    }
    expiryCache = { at: now, value };
    return value;
}

function planLine() {
    const state = expiryState();
    if (!state.ok) return `Plan: no valid expiry on file (${state.raw}) — service suspended until an administrator sets one`;
    if (state.expired) return `Plan: expired on ${state.raw}`;
    if (state.left <= 3) return `Plan: ${state.left} day(s) left (expires ${state.raw}). Please renew soon.`;
    return `Plan: ${state.left} days left (expires ${state.raw})`;
}

function summaryText(key, title) {
    const d = getDay(key);
    const lines = [
        `${title} (${key})`,
        '',
        `Statuses seen: ${d.seen}`,
        `Statuses reacted to: ${d.reacted}`,
        `Reactions sent: ${d.reactions}`,
        `Skipped (paused, blocked or daily limit): ${d.skipped}`,
        `Failed: ${d.failed}`,
        `Uptime: ${Math.min(100, Math.round((d.online || 0) / 14.4))}%`,
        '',
        `Bot is ${settings.enabled ? 'ON' : 'PAUSED'}`
    ];
    const plan = planLine();
    if (plan) lines.push(plan);
    lines.push('', 'Send !help to see commands.');
    return lines.join('\n');
}

function settingsSnapshot() {
    const lines = [];
    if (!settings.enabled) lines.push('⏸️ Paused (!on to resume)');
    if (settings.pausedUntil && Date.now() < settings.pausedUntil)
        lines.push(`⏸️ Paused until ${new Date(settings.pausedUntil).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })}`);
    if (settings.quiet) lines.push(`🌙 Quiet hours ${settings.quiet[0]}:00-${settings.quiet[1]}:00 (reactions skipped then)`);
    if (settings.dailyCap > 0) lines.push(`📉 Daily cap: ${settings.dailyCap} statuses`);
    if (settings.vipOnly) lines.push('⭐ VIP-only mode (everyone else is skipped)');
    if (settings.blocked && settings.blocked.length) lines.push(`🚫 ${settings.blocked.length} contact(s) blocked`);
    return lines.length ? lines.join('\n') : 'No restrictions active.';
}

function helpLine(cmd, desc) {
    return cmd + '\n_____' + desc;
}
const HELP = [
    '📋 *COMMANDS*',
    '',
    '*📊 REPORTS*',
    helpLine('!status', 'bot state and today\'s numbers'),
    helpLine('!summary', 'today so far'),
    helpLine('!yesterday', 'yesterday\'s totals'),
    helpLine('!week', 'last 7 days'),
    helpLine('!month', 'last 30 days'),
    helpLine('!top', 'contacts you react to most'),
    helpLine('!expiry', 'days left on your plan'),
    '',
    '*🎛️ CONTROL*',
    helpLine('!on / !off', 'resume or pause reactions'),
    helpLine('!pause 2', 'pause for 2 hours'),
    helpLine('!quiet 22 6', 'no reactions 10pm–6am (!quiet off)'),
    helpLine('!cap 50', 'max statuses per day (0 = no limit)'),
    helpLine('!age 60', 'ignore statuses older than 60 seconds'),
    helpLine('!vacation 5', 'pause for 5 days, auto-resumes'),
    helpLine('!vacation off', 'come back early'),
    '',
    '*📵 CALL REJECTION* (off by default)',
    helpLine('!callreject all', 'reject every call'),
    helpLine('!callreject only 2547XXXXXXXX', 'reject only this number'),
    helpLine('!callreject except 2547XXXXXXXX', 'reject everyone except this number'),
    helpLine('!callreject day monday', 'limit to one day'),
    helpLine('!callreject time 22 6', 'limit to a time window'),
    helpLine('!callreject off', 'turn off'),
    '',
    '*🟢 PRESENCE*',
    helpLine('!online on / off', 'always show as online'),
    helpLine('!fake typing', 'show typing... to people who message you'),
    helpLine('!fake recording', 'show recording audio...'),
    helpLine('!fake both', 'randomly show either'),
    helpLine('!fake off', 'disable'),
    helpLine('!antidelete on / off', 'copy deleted messages and statuses into your own chat'),
    helpLine('!viewonce on / off', 'save view-once photos and videos (premium)'),
    '',
    '*🐞 SUPPORT*',
    helpLine('!bug my reactions stopped working', 'report an issue'),
    helpLine('!admin can I get an extra day?', 'message the owner'),
    helpLine('!call', 'ask the owner to call you'),
    '',
    '*👥 CONTACTS*',
    helpLine('!block 2547XXXXXXXX', 'skip a contact'),
    helpLine('!unblock 2547XXXXXXXX', 'unblock a contact'),
    helpLine('!blocked', 'list blocked contacts'),
    helpLine('!vip add 2547XXXXXXXX', 'react to VIPs only'),
    helpLine('!vip on / off', 'toggle VIP-only mode'),
    '',
    '*✨ YOUR STYLE*',
    helpLine('!sigemoji 🌸', 'your signature emoji'),
    helpLine('!reactions', 'reactions per status on your plan'),
    helpLine('!text4 Say hi 👋', 'your 4th reaction text (Standard and Premium)'),
    helpLine('!text5 Have a great day', 'your 5th reaction text (Standard and Premium)'),
    helpLine('!text6 You matter 💖', 'your 6th reaction text (Premium)'),
    helpLine('!emojis 🌹 😍 💖', 'pick your own first-emoji set'),
    helpLine('!theme love', 'love / business / faith / motivation / swahili'),
    helpLine('!smart on / off', 'AI reads each status (Premium)'),
    helpLine('!fonts', 'see all text styles'),
    helpLine('!font script', 'set a font'),
    helpLine('!preview', 'see a sample set of reactions'),
    '',
    '*🎁 REFERRALS*',
    helpLine('!refer', 'get your referral code'),
    helpLine('!share', 'a message to send friends'),
    helpLine('!referrals', 'your referral count (2 paid = 1 free week)'),
    '',
    '*🔧 OTHER*',
    helpLine('!trial', 'see your free-trial status / start an available trial'),
    helpLine('!ping', 'check the bot is alive'),
    helpLine('!restart', 'restart your bot'),
    helpLine('!resetstats', 'clear your numbers'),
    helpLine('!resetsettings', 'back to defaults')
].join('\n\n');

// ---------- Reconnect + interactive button actions ----------
async function handleReconnect(name, mode = 'code') {
    name = String(name || '').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return reply('Usage: !reconnect <client name>');
    mode = mode === 'qr' ? 'qr' : 'code';

    const targetData = path.join(__dirname, 'data', name);
    fs.mkdirSync(targetData, { recursive: true });
    const lock = path.join(targetData, 'reconnect.lock');
    try {
        if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs < 5 * 60 * 1000) {
            return reply(`A reconnect for ${name} is already in progress.`);
        }
        fs.writeFileSync(lock, String(Date.now()));

        const phone = readClientPhone(name);
        if (mode === 'code' && !phone) {
            try { fs.unlinkSync(lock); } catch {}
            return reply(`No saved phone for ${name}. Register again with !newclient ${name} <phone>.`);
        }

        const auth = path.join(__dirname, 'clients', name);
        if (fs.existsSync(auth)) {
            fs.renameSync(auth, auth + '.reconnect-' + Date.now());
        }

        const args = mode === 'qr' ? ['qr', name] : ['code', name, phone];
        const child = spawn('/usr/local/bin/bots', args, {
            cwd: __dirname,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        let done = false;
        let buf = '';
        const clearLock = () => { try { fs.unlinkSync(lock); } catch {} };
        const finish = msg => { if (!done) { done = true; reply(msg); } };
        const trialButtons = () => {
            const t = readTrialFor(name);
            const buttons = [{ id: `TRIAL_STATUS:${name}`, text: 'Trial status' }];
            if (t.status === 'available') buttons.unshift({ id: `USE_TRIAL:${name}`, text: 'Use free trial' });
            return buttons;
        };

        child.stdout.on('data', async d => {
            buf += d.toString();
            if (done) return;

            if (mode === 'code') {
                const m = buf.match(/PAIRING[_ ]CODE:\s*([A-Z0-9-]+)/i);
                if (!m) return;
                const code = m[1];
                queueUI(name, {
                    type: 'buttons',
                    text: `Reconnect requested by admin.\n\nPairing code: ${code}\n\nWhatsApp > Linked devices > Link a device > Link with phone number instead.`,
                    buttons: trialButtons(),
                    footer: 'CESKODE'
                });
                finish(`Reconnect code for ${name}: ${code}\n\nSent to the client chat too.`);
                return;
            }

            const m = buf.match(/PAIRING_QR:(\S+)/i);
            if (!m) return;
            try {
                const QRCode = require('/app/node_modules/qrcode');
                const png = await QRCode.toBuffer(m[1], { width: 640, margin: 2 });
                queueUI(name, {
                    type: 'image',
                    text: 'Reconnect requested by admin. Scan this QR in WhatsApp > Linked devices > Link a device.',
                    imageBase64: png.toString('base64')
                });
                queueUI(name, {
                    type: 'buttons',
                    text: `Free trial status for ${name}: ${trialStatusFor(name)}`,
                    buttons: trialButtons(),
                    footer: 'CESKODE'
                });
                finish(`Reconnect QR for ${name} sent to the client chat.`);
            } catch (e) {
                finish(`Reconnect QR failed for ${name}: ${e.message}`);
            }
        });
        child.stderr.on('data', d => {
            const line = d.toString().trim();
            if (line) console.error(`${TAG} reconnect ${name}: ${line}`);
        });
        child.on('error', e => { finish(`Reconnect failed for ${name}: ${e.message}`); clearLock(); });
        child.on('close', clearLock);
        setTimeout(() => finish(`Reconnect started for ${name}. If nothing arrived, check: bots logs ${name}`), 60000);
        child.unref();
    } catch (e) {
        return reply(`Reconnect failed for ${name}: ${e.message}`);
    }
}

async function handleButton(id) {
    const [action, target] = String(id || '').split(':');
    if (action === 'USE_TRIAL') {
        if (target && target !== NAME) return;
        const r = activateTrial();
        if (!r.ok) {
            return reply(r.reason === 'active'
                ? 'Your free trial is already active.'
                : 'That trial offer has expired or was already used.');
        }
        const until = new Date(r.until).toLocaleDateString('en-GB', { timeZone: TZ });
        return reply(`Free trial started! Premium features are on until ${until}.`);
    }
    if (action === 'TRIAL_STATUS') {
        if (target && target !== NAME) return;
        return reply(trialStatusText());
    }
    if (['RECONNECT', 'RECONNECT_CODE', 'RECONNECT_QR'].includes(action)) {
        if (NAME !== 'Admin') return;
        return handleReconnect(target, action === 'RECONNECT_QR' ? 'qr' : 'code');
    }
}

// ---------- Admin commands ----------
async function handleCommand(raw) {
    const parts = raw.trim().slice(1).split(/\s+/);
    const cmd = (parts.shift() || '').toLowerCase();
    const arg = parts.join(' ').trim();

    // These commands change global account/payment state and must never be
    // reachable from a client bot's own self-chat.
    const ADMIN_ONLY = new Set(['activate', 'approve', 'newclient', 'reconnect']);
    if (ADMIN_ONLY.has(cmd) && NAME !== 'Admin') return reply('Admin only.');

    switch (cmd) {
        case 'trial':
        case 'trialstatus': {
            const t = readTrial();
            if (t.status !== 'available') return reply(trialStatusText());
            const days = Number(t.days) || 2;
            return sendButtons(`Free trial available (${days} days). Start it now?`, [
                { id: `USE_TRIAL:${NAME}`, text: 'Use free trial' },
                { id: `TRIAL_STATUS:${NAME}`, text: 'Trial status' }
            ], 'CESKODE');
        }

        case 'reconnect': {
            if (NAME !== 'Admin') return reply('Admin only.');
            if (!/^[A-Za-z0-9_-]+$/.test(arg)) return reply('Usage: !reconnect <client name>');
            return sendButtons(`Reconnect ${arg}: choose how to regenerate the login code.`, [
                { id: `RECONNECT_CODE:${arg}`, text: 'Pairing code' },
                { id: `RECONNECT_QR:${arg}`, text: 'QR code' }
            ], 'CESKODE');
        }

        case 'help':
        case 'menu': {
            if (NAME === 'Admin') {
                return reply([
                    '🛠️ ADMIN COMMANDS (Admin only)',
                    '',
                    '!activate <claim id> - approve a Pay Now web submission',
                    '!approve <name> - extend/renew an existing client manually',
                    '!newclient <name> <phone> - register a new client, auto-checks trial, gives pairing code',
                    '!reconnect <name> - regenerate a fresh pairing code for a client',
                    '',
                    '— Regular commands below also work —',
                    '',
                    HELP
                ].join('\n'));
            }
            return reply(HELP);
        }

        case 'status': {
            const mins = Math.round((Date.now() - startedAt) / 60000);
            return reply(
                `✅ Bot is ${settings.enabled ? 'ON' : 'PAUSED'} and connected.\n` +
                `Reactions per status: ${planReactions()} (${clientPlan()})\n` +
                `Daily limit: ${settings.dailyCap || 'none'}\n` +
                `Blocked contacts: ${settings.blocked.length}\n` +
                `Running for: ${mins} min since last restart\n\n` +
                `${trialStatusText()}\n\n` +
                summaryText(dayKey(), '📊 Today so far') + '\n\n⚙️ Why things get skipped:\n' + settingsSnapshot()
            );
        }

        case 'summary':
        case 'today':
            return reply(summaryText(dayKey(), '📊 Today so far'));

        case 'yesterday':
            return reply(summaryText(dayKey(new Date(Date.now() - 86400000)), '📊 Yesterday'));

        case 'on':
            settings.enabled = true; saveSettings();
            return reply('▶️ Reactions are ON.');

        case 'off':
            settings.enabled = false; saveSettings();
            return reply('⏸️ Reactions are PAUSED. Send !on to resume.');

        case 'reactions': {
            const plan = clientPlan();
            const n = planReactions();
            const how = plan === 'basic'
                ? 'Basic uses 2 automatic lines plus the Ceskar ad. Text editing starts on Standard.'
                : plan === 'standard'
                    ? 'You can edit 2 lines with !text4 and !text5.'
                    : 'You can edit 3 lines with !text4, !text5 and !text6. AI writes the final line when Smart mode is on.';
            return reply(`Your ${plan} plan sends ${n} reactions per status.\n${how}`);
        }

        case 'cap': {
            const n = parseInt(arg, 10);
            if (!(n >= 0 && n <= 1000)) return reply('Use a number from 0 to 1000. Example: !cap 50 (0 = no limit)');
            settings.dailyCap = n; saveSettings();
            return reply(n ? `✅ Max ${n} statuses per day.` : '✅ No daily limit.');
        }

        case 'block': {
            const id = arg.replace(/\D/g, '');
            if (!id) return reply('Example: !block 254712345678');
            if (!settings.blocked.includes(id)) settings.blocked.push(id);
            saveSettings();
            return reply(`🚫 Blocked ${id}. The bot will skip their statuses.`);
        }

        case 'unblock': {
            const id = arg.replace(/\D/g, '');
            settings.blocked = settings.blocked.filter(x => x !== id);
            saveSettings();
            return reply(`✅ Unblocked ${id}.`);
        }

        case 'blocked':
            return reply(settings.blocked.length
                ? '🚫 Blocked:\n' + settings.blocked.join('\n')
                : 'No blocked contacts.');

        case 'expiry':
            return reply(planLine() || 'No plan date is set.');

        case 'week': {
            let t = { seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
            for (let i = 0; i < 7; i++) {
                const d = stats.days[dayKey(new Date(Date.now() - i * 86400000))];
                if (d) for (const k of Object.keys(t)) t[k] += d[k] || 0;
            }
            return reply(
                `📊 Last 7 days\n\nStatuses seen: ${t.seen}\nStatuses reacted to: ${t.reacted}\n` +
                `Reactions sent: ${t.reactions}\nSkipped: ${t.skipped}\nFailed: ${t.failed}`);
        }

        case 'top': {
            const c = Object.entries(stats.contacts || {}).sort((a, b) => b[1] - a[1]).slice(0, 5);
            return reply(c.length
                ? '🏆 Most reacted-to contacts:\n' + c.map(([n, k], i) => `${i + 1}. ${n} (${k})`).join('\n')
                : 'No data yet.');
        }

        case 'settings':
            return reply(
                '⚙️ Your settings\n\n' +
                `Bot: ${settings.enabled ? 'ON' : 'PAUSED'}\n` +
                `Paused until: ${settings.pausedUntil > Date.now() ? new Date(settings.pausedUntil).toLocaleString('en-GB', { timeZone: TZ }) : 'not paused'}\n` +
                `Reactions per status: ${planReactions()} (${clientPlan()})\n` +
                `Daily limit: ${settings.dailyCap || 'none'}\n` +
                `Quiet hours: ${settings.quiet ? settings.quiet[0] + ':00 to ' + settings.quiet[1] + ':00' : 'off'}\n` +
                `Delay between reactions: ${settings.delay || MORPH_DELAY / 1000}s\n` +
                `Emojis: ${(settings.emojis && settings.emojis.length ? settings.emojis : EMOJIS).join(' ')}\n` +
                `Blocked contacts: ${settings.blocked.length}`);

        case 'pause': {
            const h = parseFloat(arg);
            if (!(h > 0 && h <= 72)) return reply('Example: !pause 2 (pauses for 2 hours, max 72)');
            settings.pausedUntil = Date.now() + h * 3600000; saveSettings();
            return reply(`⏸️ Paused for ${h} hour(s). Send !resume to cancel.`);
        }

        case 'resume':
            settings.pausedUntil = 0; settings.enabled = true; saveSettings();
            return reply('▶️ Reactions resumed.');

        case 'quiet': {
            if (arg.toLowerCase() === 'off') {
                settings.quiet = null; saveSettings();
                return reply('✅ Quiet hours are off.');
            }
            const [a, b] = arg.split(/\s+/).map(Number);
            const ok = Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= 23 && b >= 0 && b <= 23 && a !== b;
            if (!ok) return reply('Example: !quiet 22 6 (no reactions from 10pm to 6am). Use !quiet off to turn off.');
            settings.quiet = [a, b]; saveSettings();
            return reply(`🌙 Quiet hours: no reactions from ${a}:00 to ${b}:00 (Nairobi time).`);
        }

        case 'emojis': {
            if (arg.toLowerCase() === 'reset') {
                settings.emojis = null; saveSettings();
                return reply('✅ Back to the default emojis.');
            }
            const list = arg.split(/\s+/).filter(Boolean);
            if (list.length < 2 || list.length > 10 || list.some(e => e.length > 12))
                return reply('Send 2 to 10 emojis separated by spaces. Example: !emojis 🌹 😍 💖 🔥');
            settings.emojis = list; saveSettings();
            return reply(`✅ Emojis set: ${list.join(' ')}`);
        }

        case 'delay': {
            const n = parseFloat(arg);
            if (!(n >= 2 && n <= 15)) return reply('Use 2 to 15 seconds. Example: !delay 5');
            settings.delay = n; saveSettings();
            return reply(`✅ ${n} seconds between reactions.`);
        }

        case 'ping':
            return reply('🏓 Online and working.');

        case 'restart':
            await reply('🔄 Restarting. Back in a few seconds.');
            setTimeout(() => process.exit(0), 1500);
            return;

        case 'resetstats':
            stats.days = {}; stats.contacts = {}; saveStats();
            return reply('🗑️ Your numbers were cleared.');

        case 'month': {
            let t = { seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
            for (let i = 0; i < 30; i++) {
                const d = stats.days[dayKey(new Date(Date.now() - i * 86400000))];
                if (d) for (const k of Object.keys(t)) t[k] += d[k] || 0;
            }
            return reply(`📊 Last 30 days\n\nStatuses seen: ${t.seen}\nReacted to: ${t.reacted}\nReactions sent: ${t.reactions}\nSkipped: ${t.skipped}\nFailed: ${t.failed}`);
        }

        case 'age': {
            const n = parseInt(arg, 10);
            if (!(n >= 20 && n <= 300)) return reply('Use 20 to 300 seconds. Example: !age 60');
            settings.maxAge = n; saveSettings();
            return reply(`✅ Statuses older than ${n} seconds are ignored.`);
        }

        case 'sig_old': {
            if (arg.toLowerCase() === 'reset') { settings.sayHi = null; saveSettings(); return reply('✅ Signature text reset.'); }
            if (!arg || arg.length > 40) return reply('Send up to 40 characters. Example: !sig Say hi to Mary 👉');
            settings.sayHi = arg; saveSettings();
            return reply(`✅ 4th reaction text: ${arg}`);
        }

        case 'vip': {
            const [action, num] = arg.split(/\s+/);
            const id = String(num || '').replace(/\D/g, '');
            settings.vip = settings.vip || [];
            if (action === 'add' && id) { if (!settings.vip.includes(id)) settings.vip.push(id); saveSettings(); return reply(`⭐ Added ${id}.`); }
            if (action === 'remove' && id) { settings.vip = settings.vip.filter(x => x !== id); saveSettings(); return reply(`Removed ${id}.`); }
            if (action === 'list') return reply(settings.vip.length ? '⭐ VIPs:\n' + settings.vip.join('\n') : 'No VIPs yet.');
            if (action === 'on') { settings.vipOnly = true; saveSettings(); return reply('⭐ Reacting to VIPs only.'); }
            if (action === 'off') { settings.vipOnly = false; saveSettings(); return reply('✅ Reacting to everyone again.'); }
            return reply('Use: !vip add 2547..., !vip remove 2547..., !vip list, !vip on, !vip off');
        }

        case 'resetsettings':
            for (const k of Object.keys(settings)) delete settings[k];
            Object.assign(settings, { enabled: true, reactions: 5, dailyCap: 0, blocked: [] });
            saveSettings();
            return reply('♻️ Settings are back to default.');

        case 'theme': {
            const t = arg.toLowerCase();
            if (t === 'off' || t === 'reset') { settings.theme = null; saveSettings(); return reply('✅ Back to the default time-aware lines.'); }
            if (!THEMES[t]) return reply('Themes: ' + Object.keys(THEMES).join(', ') + '. Example: !theme love  (!theme off to reset)');
            settings.theme = t; saveSettings();
            return reply(`🎨 Theme set to ${t}.`);
        }

        case 'smart': {
            const a = arg.toLowerCase();
            const premium = ctxPlan() === 'premium';
            if (a === 'on' || a === 'off') {
                if (!CTX_KEY) return reply('Smart mode needs an AI key on the server (OPENROUTER_API_KEY).');
                if (!premium) return reply('Smart mode comes with the Premium plan. Ask your seller to upgrade you.');
                settings.smart = a === 'on'; saveSettings();
                return reply(a === 'on' ? '🧠 Smart mode ON. The bot now looks at each status before reacting.' : '🧠 Smart mode OFF.');
            }
            return reply(`🧠 Smart mode: ${ctxSmartOn() ? 'ON' : 'OFF'}${premium ? "" : ' (Premium plan only)'}\nSend !smart on or !smart off`);
        }

        case 'sigemoji': {
            const a = arg.trim();
            if (!a || a.toLowerCase() === 'off' || a.toLowerCase() === 'reset') {
                settings.sigEmoji = null; saveSettings();
                return reply('✅ Signature emoji removed.');
            }
            const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(a.replace(/\s+/g, ""))].map(x => x.segment);
            if (parts.length < 1 || parts.length > 2 || !parts.every(p => /\p{Extended_Pictographic}/u.test(p)))
                return reply('Send 1 or 2 emojis. Example: !sigemoji 🌸 or !sigemoji 🌸🦋  (!sigemoji off to remove)');
            settings.sigEmoji = parts.join(""); saveSettings();
            return reply(`✅ Signature emoji: ${settings.sigEmoji}\nPreview: 💖${settings.sigEmoji}${SPACER5}Nice one ✨`);
        }

        case 'text4':
        case 'sig': {
            if (clientPlan() === 'basic') return reply('Editing reaction text comes with Standard. Your Basic plan uses 2 automatic lines and the 3rd is the Ceskar ad.');
            const a = arg.trim().replace(/\s+/g, ' ');
            if (!a) return reply(`4th reaction text: ${settings.text4 || settings.sayHi || DEFAULT_TEXT4}\nChange: !text4 Your text (max ${TEXT_MAX} characters)\nReset: !text4 reset`);
            if (a.toLowerCase() === 'reset') { settings.text4 = null; settings.sayHi = null; saveSettings(); return reply('✅ 4th text is back to the default.'); }
            if (gLen(a) > TEXT_MAX) return reply(`Too long: ${gLen(a)} characters. The limit is ${TEXT_MAX} so it fits the screen. Try a shorter one.`);
            settings.text4 = a; saveSettings();
            return reply(`✅ 4th reaction text: ${a}`);
        }

        case 'text5': {
            if (clientPlan() === 'basic') return reply('Editing reaction text comes with Standard. Your Basic plan uses 2 automatic lines and the 3rd is the Ceskar ad.');
            const a = arg.trim().replace(/\s+/g, ' ');
            if (!a) return reply(`5th reaction text: ${settings.text5 || 'automatic day/time greeting'}\nChange: !text5 Your text (max ${TEXT_MAX} characters)\nReset: !text5 reset`);
            if (a.toLowerCase() === 'reset') { settings.text5 = null; saveSettings(); return reply('✅ 5th text is back to the automatic greeting.'); }
            if (gLen(a) > TEXT_MAX) return reply(`Too long: ${gLen(a)} characters. The limit is ${TEXT_MAX} so it fits the screen. Try a shorter one.`);
            settings.text5 = a; saveSettings();
            return reply(`✅ 5th reaction text: ${a}`);
        }

        case 'text6': {
            if (clientPlan() !== 'premium') return reply('A third editable line and the AI final line come with Premium.');
            const a = arg.trim().replace(/\s+/g, ' ');
            if (!a) return reply(`6th reaction text: ${settings.text6 || DEFAULT_TEXT6}\nChange: !text6 Your text (max ${TEXT_MAX} characters)\nReset: !text6 reset`);
            if (a.toLowerCase() === 'reset') { settings.text6 = null; saveSettings(); return reply('✅ 6th text is back to the default.'); }
            if (gLen(a) > TEXT_MAX) return reply(`Too long: ${gLen(a)} characters. The limit is ${TEXT_MAX} so it fits the screen. Try a shorter one.`);
            settings.text6 = a; saveSettings();
            return reply(`✅ 6th reaction text: ${a}`);
        }

        case 'preview': {
            const sp = settings.sigEmoji || "";
            const credit = settings.credit !== false;
            const plan = clientPlan();
            const creditSig = credit ? CREDIT_EMOJI + sp : sp;
            // Premium rides the credit emoji as a signature on every line;
            // standard/basic put it in CREDIT_TEXT on the ad line only.
            const sig = (i) => (plan === 'premium' && credit) ? creditSig : sp;
            let rows;
            if (plan === 'premium') {
                rows = [
                    '🌸' + sig(0) + spaceAfter(sig(0)) + 'Keep winning 🏆',
                    '🍓' + sig(1) + spaceAfter(sig(1)) + (settings.text4 || settings.sayHi || DEFAULT_TEXT4),
                    '🧸' + sig(2) + spaceAfter(sig(2)) + (settings.text5 || 'Enjoy your evening 🌙'),
                    '🐰' + sig(3) + spaceAfter(sig(3)) + (settings.text6 || DEFAULT_TEXT6),
                    '💞' + sig(4) + spaceAfter(sig(4)) + (ctxSmartOn() ? '(AI writes this line)' : 'Have a lovely day 🌸')
                ];
            } else if (plan === 'standard') {
                rows = [
                    '🌸' + sig(0) + spaceAfter(sig(0)) + 'Keep winning 🏆',
                    '🍓' + sig(1) + spaceAfter(sig(1)) + 'Morning Mary ☀️',
                    '🧸' + sig(2) + spaceAfter(sig(2)) + (credit ? CREDIT_TEXT : 'Good morning ☀️'),
                    '🐰' + sig(3) + spaceAfter(sig(3)) + (settings.text4 || settings.sayHi || DEFAULT_TEXT4),
                    '💞' + sig(4) + spaceAfter(sig(4)) + (settings.text5 || 'Enjoy your evening 🌙')
                ];
            } else {
                rows = [
                    '🌸' + sp + spaceAfter(sp) + 'Keep winning 🏆',
                    '🍓' + sp + spaceAfter(sp) + 'Morning Mary ☀️',
                    '🧸' + sp + spaceAfter(sp) + (credit ? CREDIT_TEXT : 'Good morning ☀️')
                ];
            }
            return reply(`👀 How your ${rows.length} reactions look:\n\n` + rows.join('\n'));
        }

        case 'fake': {
            const a = arg.toLowerCase().trim();
            const map = { typing: 'typing', recording: 'recording', both: 'both', on: 'both', off: 'off' };
            if (map[a]) {
                settings.fakeMode = map[a]; saveSettings();
                if (a === 'off') return reply('✅ Fake typing and recording are OFF.');
                const what = map[a] === 'typing' ? 'typing' : map[a] === 'recording' ? 'recording' : 'typing or recording';
                return reply(`✅ ON: contacts who message you will see "${what}" for a few seconds.\nTurn off any time with !fake off`);
            }
            const cur = settings.fakeMode && settings.fakeMode !== 'off' ? settings.fakeMode.toUpperCase() : 'OFF';
            return reply(`Fake typing / recording: ${cur}\n\n!fake typing\n!fake recording\n!fake both\n!fake off`);
        }

        case 'online': {
            const a = arg.toLowerCase().trim();
            if (a === 'on' || a === 'off') {
                settings.alwaysOnline = a === 'on'; saveSettings();
                return reply(a === 'on' ? '🟢 Always online is ON.' : '⚪ Always online is OFF.');
            }
            return reply(`Always online: ${settings.alwaysOnline === false ? 'OFF' : 'ON'}\nSend !online on or !online off`);
        }

        case 'antidelete': {
            const a = arg.toLowerCase().trim();
            if (a === 'on' || a === 'off') {
                settings.antidelete = a === 'on';
                settings.antideleteStatus = a === 'on'; // keep the old key in sync
                saveSettings();
                return reply(a === 'on'
                    ? '✅ Anti-delete is ON. Deleted messages and statuses will be copied into this chat.'
                    : '✅ Anti-delete is OFF.');
            }
            return reply(`Anti-delete: ${antiDeleteOn() ? 'ON' : 'OFF'}\nSend !antidelete on or !antidelete off`);
        }

        case 'viewonce': {
            if (clientPlan() !== 'premium') {
                return reply('🔒 View-once capture is a premium feature. Send !refer to upgrade.');
            }
            const a = arg.toLowerCase().trim();
            if (a === 'on' || a === 'off') {
                settings.viewOnce = a === 'on'; saveSettings();
                return reply(a === 'on'
                    ? '✅ View-once capture is ON. Photos, videos and voice notes sent as view-once will be copied here.'
                    : '✅ View-once capture is OFF.');
            }
            return reply(`View-once capture: ${settings.viewOnce === false ? 'OFF' : 'ON'}\nSend !viewonce on or !viewonce off`);
        }

        case 'bug': {
            if (!arg) return reply('Usage: !bug describe what\u2019s wrong, e.g. !bug reactions not showing my name');
            try {
                const BUGS_FILE = path.join(__dirname, 'bugs.log');
                const stamp = new Date().toISOString();
                fs.appendFileSync(BUGS_FILE, `[${stamp}] ${NAME}: ${cleanClientText(arg)}\n`);
                const SELLER = process.env.SELLER || 'Admin';
                if (NAME !== SELLER) {
                    const mf = path.join(__dirname, 'data', SELLER, 'msg.txt');
                    try {
                        fs.mkdirSync(path.join(__dirname, 'data', SELLER), { recursive: true });
                        fs.appendFileSync(mf, `🐞 Bug from ${NAME}: ${cleanClientText(arg)}\n`);
                    } catch {}
                }
            } catch {}
            return reply('🐞 Bug reported. Thank you, we\u2019ll look into it.');
        }

        case 'admin': {
            if (!arg) return reply('Usage: !admin your message, e.g. !admin can you extend my plan a few days?');
            {
                const now = Date.now();
                const last = settings.lastAdminContact || 0;
                if (now - last < 10 * 60 * 1000) {
                    const mins = Math.ceil((10 * 60 * 1000 - (now - last)) / 60000);
                    return reply(`⏳ Please wait ${mins} more minute(s) before contacting the admin again.`);
                }
                settings.lastAdminContact = now; saveSettings();
            }
            try {
                const SELLER = 'Admin-Ceskar';
                if (NAME !== SELLER) {
                    const mf = path.join(__dirname, 'data', SELLER, 'msg.txt');
                    fs.mkdirSync(path.join(__dirname, 'data', SELLER), { recursive: true });
                    fs.appendFileSync(mf, `\u2709\ufe0f Message from ${NAME}: ${cleanClientText(arg)}\n`);
                }
            } catch {}
            return reply('\u2709\ufe0f Sent to the admin. They\u2019ll get back to you.');
        }

        case 'call': {
            {
                const now = Date.now();
                const last = settings.lastAdminContact || 0;
                if (now - last < 10 * 60 * 1000) {
                    const mins = Math.ceil((10 * 60 * 1000 - (now - last)) / 60000);
                    return reply(`⏳ Please wait ${mins} more minute(s) before contacting the admin again.`);
                }
                settings.lastAdminContact = now; saveSettings();
            }
            try {
                const SELLER = 'Admin-Ceskar';
                if (NAME !== SELLER) {
                    const mf = path.join(__dirname, 'data', SELLER, 'msg.txt');
                    fs.mkdirSync(path.join(__dirname, 'data', SELLER), { recursive: true });
                    const note = arg ? ` (note: ${cleanClientText(arg)})` : "";
                    fs.appendFileSync(mf, `\u260e\ufe0f ${NAME} is requesting a call${note}\n`);
                }
            } catch {}
            return reply('\u260e\ufe0f Call request sent. The admin will reach out to you.');
        }

        case 'refer': {
            const code = refEnsureCode();
            return reply(`🎁 Your referral code: ${code}\n\nShare it with a friend. For every 2 friends who sign up with your code AND pay, you get 1 week free added to your plan.\n\nSend !share for a ready-made message to forward.`);
        }

        case 'share': {
            const code = refEnsureCode();
            const waText = encodeURIComponent(`Hi, I'd like to get this status bot. Referral code: ${code}`);
            const link = `https://wa.me/254111742447?text=${waText}`;
            const msg = `Check out this bot from Ceskar — it's fun, affordable, and fully customizable 🌸\n\nGet a 2-day free trial: message Ceskar directly and mention code ${code}.\n\n👉 ${link}`;
            return reply(`📣 Forward this to a friend:\n\n${msg}`);
        }

        case 'referrals': {
            let r;
            try { r = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', NAME, 'referrals.json'), 'utf8')); }
            catch { r = { paidCount: 0, rewardDays: 0, log: [] }; }
            const code = settings.refCode || '(send !refer first)';
            const toNext = 2 - ((r.paidCount || 0) % 2);
            const lines = [
                `🎁 Your code: ${code}`,
                `Friends who signed up and paid: ${r.paidCount || 0}`,
                `Free weeks earned so far: ${Math.floor((r.rewardDays || 0) / 7)}`,
                `${toNext} more paid referral(s) until your next free week`
            ];
            if (r.log && r.log.length) {
                lines.push('', 'Recent:');
                for (const e of r.log.slice(-5)) lines.push(`• ${e.date}: ${e.client} paid`);
            }
            return reply(lines.join('\n'));
        }

        case 'fonts': {
            const current = settings.font === undefined ? DEFAULT_FONT : (settings.font || 'off');
            const rows = FONT_NAMES_ALL.map(f => `${f}: ${applyFont('Keep winning', f)}`);
            return reply(
                '🔤 Font styles\n\n' + rows.join('\n') +
                `\n\nCurrent: ${current}\n\nTo change: !font <name>, e.g. !font script\nPlain text: !font off`
            );
        }

        case 'font': {
            const a = arg.toLowerCase().trim();
            if (!a) {
                const current = settings.font === undefined ? DEFAULT_FONT : (settings.font || 'off');
                return reply(`Current font: ${current}\nSend !fonts to see all styles, or !font <name> to set one.`);
            }
            if (a === 'off' || a === 'plain') {
                settings.font = 'off'; saveSettings();
                return reply('✅ Font back to plain text.');
            }
            if (!FONT_NAMES_ALL.includes(a)) {
                return reply('Unknown style. Send !fonts to see the options.');
            }
            settings.font = a; saveSettings();
            const warn = FONT_NAMES_MAY_NOT_SHOW.includes(a) ? '\n⚠️ This style may show as boxes on some phones.' : "";
            return reply(`✅ Font set to ${a}.\nPreview: ${applyFont('Keep winning', a)}${warn}`);
        }

        default: {
            const known = [
                'status','summary','yesterday','week','month','top','expiry',
                'on','off','pause','resume','quiet','cap','age',
                'online','fake','antidelete','viewonce','bug','admin','call',
                'block','unblock','blocked','vip',
                'sigemoji','text4','text5','emojis','theme','smart','preview',
                'fonts','font','refer','share','referrals',
                'ping','restart','resetstats','resetsettings','help'
            ];
            function levenshtein(a, b) {
                const m = a.length, n = b.length;
                const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
                for (let j = 0; j <= n; j++) d[0][j] = j;
                for (let i = 1; i <= m; i++)
                    for (let j = 1; j <= n; j++)
                        d[i][j] = a[i - 1] === b[j - 1] ? d[i - 1][j - 1]
                            : 1 + Math.min(d[i - 1][j], d[i][j - 1], d[i - 1][j - 1]);
                return d[m][n];
            }
            let best = null, bestScore = 99;
            for (const k of known) {
                const s = levenshtein(cmd, k);
                if (s < bestScore) { bestScore = s; best = k; }
            }
            if (best && bestScore <= 2 && best !== cmd) {
                return reply(`❓ Unknown command "!${cmd}". Did you mean !${best}?\n\nSend !help to see all commands.`);
            }
            // All bot command arguments cross a shell boundary. Validate them
            // strictly and pass them as an argv array with shell:false.
            const validBotName = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);
            const runBots = (args, opts) => {
                const { spawnSync } = require('child_process');
                const r = spawnSync('/usr/local/bin/bots', args,
                    Object.assign({ cwd: __dirname, encoding: 'utf8', shell: false }, opts || {}));
                if (r.error) throw r.error;
                if (r.status !== 0) {
                    throw new Error(String(r.stderr || r.stdout || 'command failed').trim().slice(0, 200));
                }
                return r.stdout || '';
            };

            if (cmd === 'activate') {
                const rawId = arg.trim();
                if (!/^\d+$/.test(rawId)) return reply('Usage: !activate <claim id>, e.g. !activate 7');
                const claimId = Number(rawId);
                try {
                    const Database = require('/app/node_modules/better-sqlite3');
                    const ddb = new Database('/app/dashboard/dashboard.db');
                    const claim = ddb.prepare('SELECT * FROM payment_claims WHERE id = ?').get(claimId);
                    if (!claim) { ddb.close(); return reply(`No payment claim #${claimId} found.`); }
                    if (claim.status === 'activated') { ddb.close(); return reply(`Claim #${claimId} was already activated.`); }
                    if (claim.status !== 'approved') {
                        ddb.close();
                        return reply(`Claim #${claimId} is not approved for activation (status: ${claim.status}).`);
                    }
                    if (!validBotName(claim.client_name) || !['basic', 'standard', 'premium'].includes(claim.plan)) {
                        ddb.close();
                        return reply('❌ Activation blocked: invalid claim data.');
                    }
                    const expiry = nextBillingDate(claim.client_name);
                    const claimUpdate = ddb.prepare(
                        "UPDATE payment_claims SET status='activated', activated_at=? WHERE id=? AND status='approved'"
                    ).run(new Date().toISOString(), claimId);
                    if (claimUpdate.changes === 0) {
                        ddb.close();
                        return reply(`Claim #${claimId} was already processed.`);
                    }
                    try {
                        runBots(['plan', claim.client_name, claim.plan]);
                        runBots(['setexpiry', claim.client_name, expiry]);
                    } catch (err) {
                        ddb.prepare("UPDATE payment_claims SET status='approved', activated_at=NULL WHERE id=? AND status='activated'")
                            .run(claimId);
                        ddb.close();
                        throw err;
                    }
                    ddb.close();
                    const cdd = require('path').join(__dirname, 'data', claim.client_name);
                    require('fs').mkdirSync(cdd, { recursive: true });
                    require('fs').appendFileSync(require('path').join(cdd, 'msg.txt'), `🎉 Payment confirmed! Your ${claim.plan} plan is now active until ${expiry}. Thank you!\n`);
                    return reply(`✅ Activated claim #${claimId}: ${claim.client_name} → ${claim.plan} plan until ${expiry}.`);
                } catch (err) { return reply(`❌ Activation failed: ${err.message}`); }
            }

            if (cmd === 'approve') {
                const target = arg.trim();
                if (!validBotName(target)) return reply('Usage: !approve <client name> (letters, numbers, _ and - only)');
                try {
                    const expiry = nextBillingDate(target);
                    runBots(['setexpiry', target, expiry]);
                    const cdd = require('path').join(__dirname, 'data', target);
                    require('fs').mkdirSync(cdd, { recursive: true });
                    require('fs').appendFileSync(require('path').join(cdd, 'msg.txt'), `✅ Your plan is active until ${expiry}. Thank you!\n`);
                    return reply(`✅ Approved ${target} until ${expiry}.`);
                } catch (err) { return reply(`❌ Approve failed for ${target}: ${err.message}`); }
            }

            if (cmd === 'newclient') {
                const parts = arg.trim().split(/\s+/);
                const target = parts[0];
                const phone = (parts[1] || '').replace(/\D/g, '');
                if (!validBotName(target) || !/^\d{9,15}$/.test(phone)) return reply('Usage: !newclient <name> <phone>, e.g. !newclient Mary 254712345678');
                try {
                    const Database = require('/app/node_modules/better-sqlite3');
                    const ddb = new Database('/app/dashboard/dashboard.db');
                    const used = ddb.prepare('SELECT * FROM trial_used WHERE phone = ?').get(phone);
                    const eligible = !used || used.admin_override;
                    ddb.close();
                    const botArgs = ['code', target, phone];
                    if (eligible) botArgs.push('--trial');
                    const out = runBots(botArgs, { timeout: 180000 });
                    if (eligible) {
                        const ddb2 = new Database('/app/dashboard/dashboard.db');
                        ddb2.prepare('INSERT OR REPLACE INTO trial_used (phone, used_at, admin_override) VALUES (?, ?, 0)').run(phone, new Date().toISOString());
                        ddb2.close();
                    }
                    const codeMatch = out.match(/PAIRING CODE:\s*([A-Z0-9-]+)/i);
                    const pairCode = codeMatch ? codeMatch[1] : null;
                    return reply(`✅ Created ${target} (${phone})${eligible ? ', 2-day trial started' : ', NO trial (already used — use !approve after they pay)'}.${pairCode ? `\n\n📋 Pairing code to forward: ${pairCode}` : '\n\n⚠️ No pairing code captured — check bots logs ' + target + ' and run bots qr/code manually if needed.'}`);
                } catch (err) { return reply(`❌ Failed to create ${target}: ${err.message}`); }
            }

            if (cmd === 'vacation') {
                const parts = arg.trim().split(/\s+/);
                const days = parseInt(parts[0], 10);
                if (parts[0] === 'off') {
                    settings.vacationUntil = null; settings.enabled = true; saveSettings();
                    return reply('✅ Back from vacation, bot resumed.');
                }
                if (!days || days < 1 || days > 60) return reply('Usage: !vacation <days> (max 60), or !vacation off');
                settings.vacationUntil = Date.now() + days * 86400000;
                settings.enabled = false;
                saveSettings();
                const resumeDate = new Date(settings.vacationUntil).toLocaleDateString('en-GB', { timeZone: TZ });
                return reply(`🏖️ Vacation mode ON for ${days} day(s). Auto-resumes on ${resumeDate}. Use !vacation off to return early.`);
            }

            if (cmd === 'callreject') {
                const parts = arg.trim().split(/\s+/);
                const sub1 = (parts[0] || '').toLowerCase();
                const { validate: validateSetting } = require('./settings-schema.js');
                const DEFAULT_CR = { mode: 'off', numbers: [], day: 'all', from: null, to: null };
                const current = settings.callReject || DEFAULT_CR;
                if (!sub1 || sub1 === 'status') {
                    const cr = current;
                    const lines = [`📵 Call rejection: ${cr.mode === 'off' ? 'OFF' : String(cr.mode).toUpperCase()}`];
                    if (cr.mode !== 'off') {
                        if (cr.numbers && cr.numbers.length) lines.push(`Numbers: ${cr.numbers.join(', ')}`);
                        lines.push(`Day: ${cr.day || 'all'}`);
                        lines.push(`Time: ${cr.from != null ? cr.from + ':00 to ' + cr.to + ':00' : 'all day'}`);
                    }
                    return reply(lines.join('\n'));
                }
                if (sub1 === 'reset') { settings.callReject = Object.assign({}, DEFAULT_CR, { numbers: [] }); saveSettings(); return reply('✅ Call rejection reset.'); }

                let candidate;
                if (sub1 === 'off' || sub1 === 'all') {
                    candidate = Object.assign({}, current, { mode: sub1 });
                } else if (sub1 === 'only' || sub1 === 'except') {
                    const num = String(parts[1] || '').replace(/\D/g, '');
                    if (num.length < 7 || num.length > 15) return reply('Use a valid phone number, e.g. !callreject only 254712345678');
                    const numbers = Array.isArray(current.numbers) ? current.numbers.slice() : [];
                    if (!numbers.includes(num)) numbers.push(num);
                    candidate = Object.assign({}, current, { mode: sub1, numbers });
                } else if (sub1 === 'day') {
                    candidate = Object.assign({}, current, { day: String(parts[1] || '').toLowerCase() });
                } else if (sub1 === 'time') {
                    if (String(parts[1] || '').toLowerCase() === 'off') {
                        candidate = Object.assign({}, current, { from: null, to: null });
                    } else {
                        candidate = Object.assign({}, current, {
                            from: parts[1] === undefined ? null : Number(parts[1]),
                            to: parts[2] === undefined ? null : Number(parts[2])
                        });
                    }
                } else {
                    return reply('Usage: !callreject off | all | only 2547XXX | except 2547XXX | day monday | time 22 6 | time off | status | reset');
                }

                // Same validation the app uses; a broken command cannot write bad settings.
                const check = validateSetting('callReject', candidate, { now: Date.now() });
                if (!check.ok) return reply('❌ ' + check.error);
                settings.callReject = check.value;
                saveSettings();
                if (sub1 === 'off') return reply('✅ Call rejection OFF.');
                if (sub1 === 'all') return reply('📵 Rejecting ALL calls.');
                if (sub1 === 'only' || sub1 === 'except') return reply(`📵 Rejecting calls ${sub1 === 'only' ? 'only from' : 'except from'}: ${settings.callReject.numbers.join(', ')}`);
                if (sub1 === 'day') return reply(`📅 Call rejection active only on: ${settings.callReject.day}`);
                return reply(`⏰ Call rejection active ${settings.callReject.from}:00 to ${settings.callReject.to}:00`);
            }

            return reply('❓ Unknown command. Send !help to see the list of commands.');
        }
    }
}

// ---------- Daily summary at 8am ----------
let sendingSummary = false;
const SUMMARY_HOURS = [8, 20];
function periodSummaryText() {
    const p = stats.period || { seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
    return [
        `☀️ 12-hour summary`, '',
        `Statuses seen: ${p.seen}`,
        `Statuses reacted to: ${p.reacted}`,
        `Reactions sent: ${p.reactions}`,
        `Skipped: ${p.skipped}`,
        `Failed: ${p.failed}`, '',
        `⚙️ Why things get skipped:\n${settingsSnapshot()}`, '',
        `Bot is ${settings.enabled ? 'ON' : 'PAUSED'}`
    ].join('\n');
}
async function maybeSendDailySummary() {
    if (!connectedSince || sendingSummary) return;
    const h = hourNow();
    const slot = SUMMARY_HOURS.find(sh => h >= sh && h < sh + 1);
    if (slot === undefined) return;
    const stamp = `${dayKey()}-${slot}`;
    if (stats.lastSummary === stamp) return;

    sendingSummary = true;
    try {
        await reply(periodSummaryText());
        const plan = planLine();
        if (plan && /\b([0-3]) day/.test(plan)) await reply('⏰ ' + plan);
        stats.lastSummary = stamp;
        stats.period = { since: new Date().toISOString(), seen: 0, reacted: 0, reactions: 0, skipped: 0, failed: 0 };
        saveStats();
        console.log(`${TAG} 12-hour summary sent`);
    } catch (err) {
        console.error(`${TAG} Summary failed: ${err?.message || err}`);
    } finally {
        sendingSummary = false;
    }
}
setInterval(() => { maybeSendDailySummary(); }, 30 * 1000);

// Messages from the seller (bots msg / bots broadcast) arrive as a file.
const MSG_FILE = path.join(DATA_DIR, 'msg.txt');
let sendingMsg = false;
setInterval(async () => {
    if (!connectedSince || sendingMsg || !fs.existsSync(MSG_FILE)) return;
    sendingMsg = true;
    try {
        const text = fs.readFileSync(MSG_FILE, 'utf8').trim();
        if (text) await reply('📢 ' + text);
        fs.unlinkSync(MSG_FILE);
        console.log(`${TAG} Message from admin delivered`);
    } catch (err) {
        console.error(`${TAG} Admin message failed: ${err?.message || err}`);
    } finally {
        sendingMsg = false;
    }
}, 30 * 1000);

// Interactive cards queued by the admin CLI or by button actions.
let sendingUI = false;
setInterval(async () => {
    if (!connectedSince || sendingUI || !fs.existsSync(UI_QUEUE_FILE)) return;
    sendingUI = true;
    try {
        const parsed = JSON.parse(fs.readFileSync(UI_QUEUE_FILE, 'utf8'));
        const arr = Array.isArray(parsed) ? parsed : [];
        const job = arr.shift();
        if (job) {
            if (job.type === 'buttons' && Array.isArray(job.buttons)) {
                await sendButtons(job.text, job.buttons, job.footer);
            } else if (job.type === 'image' && job.imageBase64) {
                await sendImage(job.text, job.imageBase64);
            } else {
                await reply(job.text);
            }
            fs.writeFileSync(UI_QUEUE_FILE, JSON.stringify(arr));
            console.log(`${TAG} UI job delivered (${job.type || 'text'})`);
        } else {
            fs.unlinkSync(UI_QUEUE_FILE);
        }
    } catch (err) {
        console.error(`${TAG} UI queue failed: ${err?.message || err}`);
    } finally {
        sendingUI = false;
    }
}, 5000);

// ---------- Status reactions ----------
// ---------- Reaction format: cute emoji + shush + 5 invisible chars + text ----------
const CUTE_EMOJIS = [
    '🥰','😍','😘','💖','💗','💓','💞','💕','💝','💘','🩷','🤍','💜','🩵','💙','💚','💛','🧡',
    '🫶','🥹','😊','😇','🤗','🧸','🐰','🐻','🐼','🐥','🐱','🦋','🌸','🌷','🪷','🌺','🌼','💐',
    '🍓','🍒','🍑','🧁','🍭','🎀','🌈','☁️','✨','💫','🌟'
];
const SIG = '🤫';
const SPACER5 = '\u2800\u2800\u2800\u2800\u2800';
const SAY_HI = 'Say hi to Ceskar 👉';

// Day and time aware text (Nairobi time).
const DAY_LINES = {
    Monday:    ['New week, new wins 💪', 'Have a great Monday ☀️', 'Happy Monday 🌸'],
    Tuesday:   ['Happy Tuesday 🌸', 'Make Tuesday count ✨', 'Keep going 💪'],
    Wednesday: ['Happy Wednesday 🌼', 'Halfway there 🙌', 'Midweek vibes ✨'],
    Thursday:  ['Happy Thursday 🌺', 'Almost Friday 🙌', 'Keep shining ✨'],
    Friday:    ['Happy Friday 🎉', 'Friday vibes 🥂', 'Weekend loading 🎊'],
    Saturday:  ['Saturday vibes ☀️', 'Happy Saturday 🎉', 'Enjoy your weekend 🌸'],
    Sunday:    ['Happy Sunday 🙏', 'Blessed Sunday 🕊️', 'Sunday vibes 🌤️']
};
const TIME_LINES = {
    dawn:       ['Sleep tight 🌙', 'Still up? 👀', 'Sweet dreams 🌙'],
    morning:    ['Wakey wakey ☀️', 'Rise and shine 🌅', 'Good morning 🌞'],
    midmorning: ['Good morning ☀️', 'Have a productive day 💪', 'Make today count ✨'],
    midday:     ['Enjoy your afternoon 🌤️', 'Lunch time vibes 🍽️', 'Stay awesome 😎'],
    afternoon:  ['Good afternoon ✨', 'Finish strong 💪', 'Keep glowing 🌸'],
    evening:    ['Good evening 🌆', 'Evening vibes 🌇', 'Relax and unwind 🌸'],
    night:      ['Goodnight 🌙', 'Sweet dreams 😴']
};
function timeWishPoolBase() {
    try {
        const h = hourNow();
        const weekday = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: TZ });
        let slot = 'night';
        if (h < 5) slot = 'dawn';
        else if (h < 9) slot = 'morning';
        else if (h < 12) slot = 'midmorning';
        else if (h < 15) slot = 'midday';
        else if (h < 18) slot = 'afternoon';
        else if (h < 21) slot = 'evening';
        const pool = [...(TIME_LINES[slot] || []), ...(DAY_LINES[weekday] || [])];
        return pool.length ? pool : ['Stay blessed 💖'];
    } catch {
        return ['Stay blessed 💖'];
    }
}
const THEMES = {
    love:       ['You are loved 💖', 'Sending you love 🥰', 'You make life sweeter 🍓', 'Thinking of you 💕', 'You deserve the best 🌹'],
    business:   ['Keep hustling 💼', 'Success is coming 📈', 'Big moves only 🚀', 'Stay focused 💪', 'Your time is now ✨'],
    faith:      ['God is with you 🙏', 'Stay blessed 🕊️', 'Favour follows you ✨', 'Walk in faith 🌤️', 'Grace upon grace 🙌'],
    motivation: ['You got this 💪', 'Never give up 🔥', 'Keep pushing 🚀', 'Dream big ⭐', 'Today is your day 🌟'],
    swahili:    ['Hongera sana 🎉', 'Mungu akubariki 🙏', 'Endelea kupambana 💪', 'Siku njema ☀️', 'Uko vizuri 😍']
};
// Fixed-date holidays (MM-DD). Add Eid etc. by hand each year.
const SPECIAL_DAYS = {
    '01-01': ['Happy New Year 🎆', 'New year, new wins 🥂'],
    '02-14': ['Happy Valentine\'s 💖', 'Love is in the air 🌹'],
    '05-01': ['Happy Labour Day 💼'],
    '06-01': ['Happy Madaraka Day 🇰🇪'],
    '10-20': ['Happy Mashujaa Day 🇰🇪'],
    '12-12': ['Happy Jamhuri Day 🇰🇪'],
    '12-24': ['Merry Christmas Eve 🎄'],
    '12-25': ['Merry Christmas 🎄', 'Christmas blessings 🎁'],
    '12-26': ['Happy Boxing Day 🎁']
};
function timeWishPool() {
    try {
        const special = SPECIAL_DAYS[dayKey().slice(5)] || [];
        const themed = settings.theme && THEMES[settings.theme] ? THEMES[settings.theme] : null;
        const base = themed || timeWishPoolBase();
        return special.length ? [...special, ...special, ...base] : base;
    } catch { return timeWishPoolBase(); }
}
const shuffleArr = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
};

function planReactions() {
    // 5 is the safe maximum. More reactions per status looks like spam.
    return clientPlan() === 'basic' ? 3 : 5;
}
// ---------- Human-style lines (time + status type + name) ----------
const NAME_LINES = [
    'Nice one, {n} 😍', 'Love this, {n} 🥰', '{n} you’re glowing ✨', 'Hey {n} 🌸',
    'Looking good, {n} 😍', 'Safi sana, {n} 👏', '{n} this is lovely 🥰', 'Okay {n} 🔥'
];
const GENERIC_LINES = ['Love this 🥰', 'Nice one ✨', 'Safi 👏', 'Poa sana 🔥', 'So good 😍', 'Beautiful 🌸'];
const KIND_LINES = {
    photo: ['okay that pic 😍', 'Nice pic 😍', 'That photo though 🔥', 'Looking good ✨', 'Love this pic 🥰', 'Picture perfect 📸'],
    video: ['Loved this video 😍', 'Okay this is nice 🔥', 'This video 🔥', 'Love the vibe 🥰', 'Safi sana 👏'],
    text:  ['Facts 💯', 'So true 🙌', 'Needed this today 🙏', 'Well said ✨', 'Real talk 💯', 'Preach 🙌'],
    audio: ['Love this song 🎶', 'Nice track 🔥', 'This one is a vibe 🎧'],
    other: ['Love this 🥰', 'Nice one ✨', 'Safi 👏']
};
const recentLines = new Map();

function statusKind(msg) {
    // Reuse the full unwrapper (8 levels, all known wrappers) so a deeply
    // nested ephemeral/view-once status picks the right line pool.
    // adWrap takes the message payload, not the full wrapper.
    const m = adWrap(msg.message);
    if (m.imageMessage) return 'photo';
    if (m.videoMessage) return 'video';
    if (m.audioMessage) return 'audio';
    if (m.extendedTextMessage || m.conversation) return 'text';
    return 'other';
}

function firstName(raw) {
    const t = String(raw || '').trim().split(/\s+/)[0] || '';
    if (!t || t.length > 15 || !/^[\p{L}][\p{L}'’-]*$/u.test(t)) return '';
    return t.charAt(0).toUpperCase() + t.slice(1);
}

function buildHumanLines(msg, contact) {
    const kind = statusKind(msg);
    const first = firstName(msg.pushName);
    const recent = recentLines.get(contact) || [];
    const pickFresh = (pool) => {
        const fresh = pool.filter(x => !recent.includes(x));
        const line = pickRandom(fresh.length ? fresh : pool);
        recent.push(line);
        return line;
    };
    const timePool = timeWishPool();
    const namePool = first ? NAME_LINES.map(t => t.replace('{n}', first)) : GENERIC_LINES;

    const l1 = pickFresh(timePool);
    const l2 = pickFresh(KIND_LINES[kind] || KIND_LINES.other);
    const l3 = pickFresh(namePool);                 // the name goes on reaction 3
    let l5 = pickFresh(timePool);
    if (l5 === l1) l5 = pickRandom(GENERIC_LINES);

    while (recent.length > 12) recent.shift();
    recentLines.set(contact, recent);
    if (recentLines.size > 2000) recentLines.delete(recentLines.keys().next().value);

    console.log(`${TAG} lines: kind=${kind} name=${first || 'none'}`);
    return [l1, l2, l3, '', l5];                    // slot 4 is the signature line
}

// CONTEXT-ENGINE: reads captions (and, in Smart mode, the picture) so reactions fit the post.
const TEXT_MAX = 24;                           // max visible characters for the 4th and 5th text
const DEFAULT_TEXT4 = 'Keep winning 🏆';  // neutral default
const DEFAULT_TEXT6 = 'You matter 💖';    // Premium third editable line
const CREDIT_TEXT = 'Bot made by Ceskar 🤫';
const CREDIT_EMOJI = '🤫';
const CUTE_POOL = [
    '🌹','🌷','🌸','🌺','🌼','🪷','💐','🌻',
    '💖','💗','💓','💞','💕','💝','💘','🩷','🤍','💜','🩵','💙','💚','💛','🧡','❤️',
    '🥰','😍','😘','🥹','🫶',
    '🧸','🦋','🐰','🐻','🐼','🐥','🐱',
    '🍓','🍒','🍑','🧁','🍭','🎀',
    '🌈','☁️','✨','💫','🌟','🕊️'
];
const EXTRA_BLANKS = '\u2800\u2800';
const spaceAfter = (sig) => sig ? SPACER5 : SPACER5 + EXTRA_BLANKS;
const gLen = (s) => {
    try { return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].length; }
    catch { return [...s].length; }
};
function ctxEnv(name) {
    try {
        const t = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
        const m = t.match(new RegExp('^\\s*' + name + '\\s*=\\s*(.+?)\\s*$', 'm'));
        if (m) return m[1].replace(/^["']|["']$/g, "");
    } catch {}
    return process.env[name] || "";
}
// OpenRouter is used when its key is present; Anthropic remains a fallback.
const CTX_OR_KEY = ctxEnv('OPENROUTER_API_KEY');
const CTX_ANT_KEY = ctxEnv('ANTHROPIC_API_KEY');
const CTX_KEY = CTX_OR_KEY || CTX_ANT_KEY;
const CTX_PROVIDER = CTX_OR_KEY ? 'openrouter' : 'anthropic';
const CTX_MODEL = ctxEnv('OPENROUTER_MODEL')
    || (CTX_PROVIDER === 'openrouter' ? 'qwen/qwen3.7-flash' : 'claude-haiku-5-5');
const CTX_AI_DAILY_CAP = 300;
let ctxAiBusy = 0;

const CTX_SENSITIVE = /\b(rip|r\.i\.p|rest in peace|funeral|burial|obituary|condolences|passed away|has died|have died|my late|flood|floods|flooding|landslide|accident|crash|tragedy|disaster|killed|kidnapped|pray for|please pray|prayers for|pumzika kwa amani|amefariki|msiba|mazishi|ajali|mafuriko|marehemu|tuombee|kifo)\b/i;
const CTX_SENSITIVE_EMOJI = /[\u26B0\u{1FAA6}\u{1F56F}\u{1F494}]/u;
const CTX_FUNNY = /\b(lol|lmao|haha+|hehe+|meme|funny|joke|comedy)\b|[\u{1F602}\u{1F923}\u{1F639}]/iu;

const CTX_NEUTRAL = ['Nice one ✨', 'Seen this 👀', 'Love it 🙌', 'Safi 👏', 'Noted 👌', 'Thanks for sharing 🙏'];
const CTX_FUNNY_LINES = ['Haha good one 🙌', 'This is gold ✨', 'Okay that works 🙌', 'Too good 👏'];
const CTX_KIND = {
    text:  ['Facts 💯', 'So true 🙌', 'Well said ✨', 'Real talk 💯'],
    video: ['Nice video 🙌', 'Good one ✨', 'Safi 👏'],
    audio: ['Nice track 🎶', 'Good vibes 🎧']
};
const CTX_NEUTRAL_NAME = ['Hey {n} 🌸', 'Hi {n} 👋', 'Seen, {n} 👀', 'Thanks for sharing, {n} 🙏', '{n}! 🙌', 'Noted, {n} ✨'];
const CTX_WARM_NAME = ['Looking good, {n} 😍', '{n} you’re glowing ✨', 'Love this, {n} 🥰', 'Safi sana, {n} 👏', 'Nice one, {n} 😍'];

const CTX_PROMPT = [
    'You write ONE short WhatsApp status reaction for the post below.',
    'Rules:',
    '- 2 to 5 words, at most 30 characters, with at most one emoji at the end. Never use laughing emojis.',
    '- Match the post. For a meme or joke, react to the humor. For news, damage, floods, accidents, illness, death or any sad or serious post, set sensitive to true and write a short caring line such as Pole sana.',
    '- Only compliment how someone looks if the post is a selfie, portrait or group photo of people.',
    '- Never say beautiful, looking good or lovely about floods, damage, memes, screenshots, food, products or text posts.',
    '- If the caption is in Swahili or Sheng, answer in the same language.',
    'Reply with JSON only, no other text: {"category":"selfie|group|food|scenery|meme|news|tragedy|quote|product|event|pet|other","sensitive":false,"line":"..."}'
].join('\n');

function ctxPlan() {
    return clientPlan();
}
function ctxSmartOn() {
    return !!CTX_KEY && ctxPlan() === 'premium' && settings.smart !== false;
}
function ctxUnwrap(message) {
    let m = message || {};
    for (let i = 0; i < 4; i++) {
        const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
                      m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message ||
                      m.documentWithCaptionMessage?.message;
        if (!inner) break;
        m = inner;
    }
    return m;
}
function ctxInfo(msg) {
    const m = ctxUnwrap(msg.message);
    let kind = 'other', caption = "";
    if (m.imageMessage) { kind = 'photo'; caption = m.imageMessage.caption || ""; }
    else if (m.videoMessage) { kind = 'video'; caption = m.videoMessage.caption || ""; }
    else if (m.audioMessage) { kind = 'audio'; }
    else if (m.extendedTextMessage || m.conversation) { kind = 'text'; caption = m.extendedTextMessage?.text || m.conversation || ""; }
    return { m, kind, caption: String(caption).slice(0, 500) };
}
function ctxFirstName(raw) {
    const t = String(raw || "").trim().split(/\s+/)[0] || "";
    if (!t || t.length > 15 || !/^[\p{L}][\p{L}'’-]*$/u.test(t)) return "";
    return t.charAt(0).toUpperCase() + t.slice(1);
}
const ctxRecent = new Map();
function ctxPick(pool, recent) {
    const fresh = pool.filter(x => !recent.includes(x));
    const line = pickRandom(fresh.length ? fresh : pool);
    recent.push(line);
    return line;
}

async function ctxAskAI(msg, info) {
    if (ctxAiBusy >= 4) return null;
    const day = getDay(dayKey());
    if ((day.ai || 0) >= CTX_AI_DAILY_CAP) return null;
    ctxAiBusy++;
    try {
        let buf = null, mime = 'image/jpeg';
        const im = info.m.imageMessage, vm = info.m.videoMessage;
        if (im) {
            const mt = String(im.mimetype || 'image/jpeg').split(';')[0];
            if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mt)) {
                try {
                    const dl = require('@whiskeysockets/baileys').downloadMediaMessage;
                    const b = await withTimeout(
                        dl(msg, 'buffer', {}, { logger: P({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }), 6000);
                    if (b && b.length > 0 && b.length <= 3500000) { buf = b; mime = mt; }
                } catch {}
            }
        }
        if (!buf) {
            const th = im?.jpegThumbnail || vm?.jpegThumbnail;
            if (th && th.length) { buf = typeof th === 'string' ? Buffer.from(th, 'base64') : Buffer.from(th); mime = 'image/jpeg'; }
        }
        if (!buf && !info.caption) return null;

        const promptText = CTX_PROMPT + '\n\nCaption: ' + (info.caption || '(none)') + '\nPost type: ' + info.kind;
        const openrouter = CTX_PROVIDER === 'openrouter';
        const content = [];
        if (openrouter) {
            if (buf) content.push({ type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + buf.toString('base64') } });
            content.push({ type: 'text', text: promptText });
        } else {
            if (buf) content.push({ type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } });
            content.push({ type: 'text', text: promptText });
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 7000);
        const url = openrouter ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.anthropic.com/v1/messages';
        const headers = openrouter
            ? { 'content-type': 'application/json', 'Authorization': 'Bearer ' + CTX_KEY, 'HTTP-Referer': 'https://ceskode.com', 'X-Title': 'CESKODE Status Bot' }
            : { 'content-type': 'application/json', 'x-api-key': CTX_KEY, 'anthropic-version': '2023-06-01' };
        const res = await fetch(url, {
            method: 'POST',
            signal: ctrl.signal,
            headers,
            body: JSON.stringify({ model: CTX_MODEL, max_tokens: 120, messages: [{ role: 'user', content }] })
        });
        clearTimeout(timer);
        if (!res.ok) { console.error(`${TAG} Smart mode API error ${res.status} (check the key, balance and model name)`); return null; }

        const data = await res.json();
        let txt = '';
        if (openrouter) {
            const c = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
            txt = Array.isArray(c) ? c.map(x => x && x.text ? x.text : '').join('') : String(c || '');
        } else {
            txt = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join("");
        }
        const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
        let line = String(j.line || "").trim().replace(/\s+/g, ' ');
        if (line.length > 40 || /[\u{1F602}\u{1F923}\u{1F639}]/u.test(line)) line = "";
        day.ai = (day.ai || 0) + 1;
        saveStats();
        return { category: String(j.category || 'other'), sensitive: !!j.sensitive, line };
    } catch (err) {
        console.error(`${TAG} Smart mode failed: ${err?.message || err}`);
        return null;
    } finally {
        ctxAiBusy--;
    }
}

// WISH-ENGINE: random wishes, time-aware greetings with the sender's name, day/time lines.
const WISH_POOL = [
    'Keep winning 🏆', 'You’re bold 💪', 'Stay strong 💪', 'You can make it 🙌', 'Keep pushing 🚀',
    'Never give up 🔥', 'You’ve got this 💪', 'Believe in yourself ✨', 'Stay focused 🎯', 'Keep going 🙌',
    'Your time is coming ⏳', 'Big things ahead 🚀', 'You’re unstoppable 🔥', 'Keep shining ✨', 'Stay blessed 🙏',
    'Favour is yours 🙌', 'Dream big ⭐', 'Go get it 💪', 'You’re doing great 👏', 'Proud of you 🥹',
    'Stay humble 🙏', 'Keep the faith 🕊️', 'Greatness is loading ⏳', 'You’re a star 🌟', 'Rise and grind 💼',
    'Own your day 💪', 'Stay winning 🏆', 'Hustle on 💼', 'Keep climbing ⛰️', 'Stay golden 🌟',
    'Keep smiling 😊', 'You’re special 🥰', 'You matter ❤️', 'Feel loved 💖', 'Stay amazing 🌸',
    'Good vibes only ✨', 'More wins ahead 🏆', 'Be fearless 🦁', 'Be brave 🦁', 'Walk tall 👑',
    'You’re a champion 🏅', 'Keep it up 👏', 'Well done 👏', 'Respect 🙌', 'Blessings your way 🙏',
    'Grace upon grace ✨', 'God is faithful 🙏', 'Stay prayerful 🙏', 'Trust the process 🌱', 'Keep growing 🌱',
    'Small steps count 👣', 'One day at a time 🌅', 'Better days ahead 🌈', 'Brighter days coming ☀️', 'Peace and love 🕊️',
    'Stay positive ✨', 'Positive vibes 🌈', 'Joy is coming 🌸', 'Keep believing ✨', 'Make it happen 🔥',
    'Focus and finish 🎯', 'Success loading 📈', 'Money coming 💰', 'Big moves only 🚀', 'Stay consistent 📈',
    'Discipline wins 🏆', 'You’re enough 🤍', 'You’re valued 🤍', 'You’re loved 💕', 'You’re capable 💪',
    'You’re powerful ⚡', 'You’re glowing ✨', 'You’re royalty 👑', 'Stay royal 👑', 'Shine bright 🌟',
    'Keep glowing 🌸', 'Spread love 💖', 'Be kind 🌷', 'Stay grateful 🙏', 'Gratitude always 🙏',
    'Count your wins 🏆', 'Celebrate yourself 🎉', 'You deserve it 🙌', 'Favour follows you ✨', 'Doors are opening 🚪',
    'Your season is here 🌻', 'Harvest is coming 🌾', 'Level up 🆙', 'Stay hungry 🔥', 'Stay hopeful 🌈',
    'Sending good energy ✨', 'Strength to you 💪', 'Courage always 🦁', 'Victory is yours 🏆', 'You’re a blessing 🙏',
    'Endelea kupambana 💪', 'Mungu akubariki 🙏', 'Utashinda 🏆', 'Hongera sana 🎉', 'Songa mbele 🚀',
    'Baraka tele 🙏', 'Kazi nzuri 👏', 'Pambana tu 💪', 'Usikate tamaa 💪', 'Mungu yu pamoja nawe 🙏'
];
const GREET_SLOTS = {
    dawn:      ['Hello {n} 🌙', 'Hey {n} 🌙'],
    morning:   ['Morning {n} ☀️', 'Good morning {n} 🌞', 'Rise and shine {n} 🌅'],
    afternoon: ['Afternoon {n} 🌤️', 'Good afternoon {n} ✨'],
    evening:   ['Evening {n} 🌆', 'Good evening {n} 🌇'],
    night:     ['Good night {n} 🌙', 'Evening {n} 🌙']
};
const GREET_ANY = ['Hello {n} 👋', 'Hi {n} 😊', 'Hey {n} 🌸'];
function slotNow() {
    const h = hourNow();
    return h < 5 ? 'dawn' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night';
}
function dayTimePool() {
    const base = typeof timeWishPoolBase === 'function' ? timeWishPoolBase() : timeWishPool();
    const sp = typeof SPECIAL_DAYS !== 'undefined' ? (SPECIAL_DAYS[dayKey().slice(5)] || []) : [];
    return sp.length ? [...sp, ...sp, ...base] : base;
}
// FAKE-PRESENCE: shows "typing" or "recording" to a contact who just messaged, only if the client turned it on.
// Every new message from the same chat extends the indicator instead of being ignored.
const fakeState = new Map();   // chat -> { until, running, kind }
async function fakePresence(jid) {
    const mode = settings.fakeMode;
    if (!mode || mode === 'off') return;

    const now = Date.now();
    let st = fakeState.get(jid);
    if (st && st.running) {
        st.until = Math.max(st.until, now + 7000 + Math.random() * 6000);   // keep it going
        return;
    }

    let active = 0;
    for (const s of fakeState.values()) if (s.running) active++;
    if (active >= 8) return;

    const kind = mode === 'recording' ? 'recording'
               : mode === 'both' ? (Math.random() < 0.5 ? 'composing' : 'recording')
               : 'composing';
    st = { until: now + 6000 + Math.random() * 9000, running: true, kind };
    fakeState.set(jid, st);
    if (fakeState.size > 1000) fakeState.delete(fakeState.keys().next().value);

    // Per-chat cleanup: 'paused' is sent exactly once per typing burst, on
    // every exit path (mode off, disconnect, socket error, normal expiry).
    // Need the flag set before the send, so a timeout after WhatsApp accepted
    // 'composing' still gets cleared.
    let needPause = false;
    const clearPresence = async () => {
        if (!needPause) return;
        needPause = false;
        try {
            await withTimeout(sock.sendPresenceUpdate('paused', jid), 10000);
        } catch (err) {
            console.error(`${TAG} Fake presence pause failed: ${err?.message || err}`);
        }
    };

    try {
        await wait(800 + Math.random() * 1500);
        while (connectedSince && settings.fakeMode && settings.fakeMode !== 'off') {
            while (Date.now() < st.until && connectedSince) {
                needPause = true;
                await withTimeout(sock.sendPresenceUpdate(st.kind, jid), 10000);
                await wait(3000);
            }
            if (!connectedSince || !settings.fakeMode || settings.fakeMode === 'off') break;
            await clearPresence();
            if (Date.now() >= st.until) break;     // a new message may have extended it meanwhile
        }
    } catch (err) {
        console.error(`${TAG} Fake presence failed: ${err?.message || err}`);
    } finally {
        await clearPresence();
        st.running = false;
    }
}

// ── ANTI-DELETE + VIEW-ONCE ──────────────────────────────────────────────────
// Every status and incoming chat message is cached for 24 hours. If WhatsApp
// sends a REVOKE (a delete), the bot forwards a copy of the original into the
// owner's own chat. View-once photos/videos are saved the same way, premium only.
const AD_TTL = 24 * 60 * 60 * 1000;
const AD_MAX = 200;
const AD_ITEM_MAX = 10 * 1024 * 1024;   // do not cache a single file above 10 MB
const AD_BYTES_MAX = 8 * 1024 * 1024;   // total media kept in memory per bot
let adBytes = 0;
const adCache = new Map();   // status id  -> { key, message, kind, caption, from, time }
const mdCache = new Map();   // message id -> { key, message, kind, caption, from, group, time }
const voSeen = new Set();
const voRetries = new Map();
const VO_RETRY_DELAY = 15000;
const VO_MAX_RETRIES = 1;
const statusLikeSeen = new Set();
const statusLikePending = new Set(); // likes waiting on the 5s cache retry
const LIKE_REACTIONS = new Set(['❤️', '❤', '💙', '💚', '💛', '🧡', '💜', '🤍', '🖤', '👍', '👍🏻', '👍🏼', '👍🏽', '👍🏾', '👍🏿', '🥰', '😍']);

let planCash = { value: '', at: 0 };
function clientPlan() {
    // The plan and trial files change rarely; read them at most once a minute.
    if (Date.now() - planCash.at < 60000) return planCash.value;
    let value = 'basic';
    try { value = fs.readFileSync(path.join(__dirname, 'plans', NAME), 'utf8').trim().toLowerCase() || 'basic'; } catch { }
    try {
        const t = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', NAME, 'trial.json'), 'utf8'));
        if (t && Number(t.until) > Date.now()) value = 'premium';
    } catch { }
    planCash = { value, at: Date.now() };
    return value;
}
function antiDeleteOn() {
    if (settings.antidelete === false) return false;
    if (settings.antidelete === true) return true;
    if (settings.antideleteStatus === false) return false;
    return true; // on by default
}
function viewOnceOn() {
    try { if (expiryState().expired) return false; } catch {}
    return clientPlan() === 'premium' && settings.viewOnce !== false;
}
// Deleted photo/video recovery is a Standard and Premium feature.
function mediaRecoveryOn() {
    return clientPlan() !== 'basic';
}

// Peel off ephemeral / view-once / caption wrappers to reach the real media.
// Track view-once wrappers at every level; inner V2 media often has no
// viewOnce flag of its own.
function adUnwrapDetailed(message) {
    let m = message || {};
    let viewOnce = false;
    for (let i = 0; i < 8; i++) {
        const keys = Object.keys(m || {});
        if (keys.some(k => /^viewOnceMessage/i.test(k))) viewOnce = true;
        const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
                      m.documentWithCaptionMessage?.message || m.viewOnceMessageV2?.message ||
                      m.viewOnceMessageV2Extension?.message || m.editedMessage?.message ||
                      m.associatedChildMessage?.message || m.groupStatusMessage?.message ||
                      m.groupStatusMessageV2?.message;
        if (!inner) break;
        m = inner;
    }
    const x = m || {};
    if (x.imageMessage?.viewOnce || x.videoMessage?.viewOnce || x.audioMessage?.viewOnce) viewOnce = true;
    return { message: x, viewOnce };
}
function adWrap(message) {
    return adUnwrapDetailed(message).message;
}
function adHasViewOnce(msg) {
    if (msg?.key?.isViewOnce === true) return true;
    return adUnwrapDetailed(msg?.message || msg).viewOnce;
}
function adDownloadCtx(message, timeoutMs) {
    const ctx = { logger: P({ level: 'silent' }) };
    if (sock && typeof sock.updateMediaMessage === 'function') {
        ctx.reuploadRequest = sock.updateMediaMessage;
    }
    return withTimeout(
        downloadMediaMessage(message, 'buffer', {}, ctx),
        timeoutMs || 45000
    );
}
function adDescribe(message) {
    const x = adWrap(message);
    if (x.imageMessage) return { kind: 'photo', caption: x.imageMessage.caption || '' };
    if (x.videoMessage) return { kind: 'video', caption: x.videoMessage.caption || '' };
    if (x.audioMessage) return { kind: 'audio', caption: '' };
    if (x.stickerMessage) return { kind: 'sticker', caption: '' };
    if (x.documentMessage) return { kind: 'document', caption: x.documentMessage.fileName || '' };
    if (x.extendedTextMessage) return { kind: 'text', caption: x.extendedTextMessage.text || '' };
    if (x.conversation) return { kind: 'text', caption: x.conversation };
    return { kind: 'other', caption: '' };
}
function adPhone(jid) {
    const n = bare(jid);
    return n ? '+' + n : 'unknown';
}
function adTime(ms) {
    return new Date(ms).toLocaleString('en-GB', {
        timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
    });
}
function adStore(map, id, entry) {
    const fresh = { ...entry, time: entry.time || Date.now() };
    map.set(id, fresh);
    if (map.size > AD_MAX) {
        const [oldId, oldEntry] = map.entries().next().value;
        if (oldEntry && oldEntry.buffer) adBytes -= oldEntry.buffer.length;
        map.delete(oldId);
    }
    return fresh;
}
function adFileSize(message) {
    const x = adWrap(message);
    const m = x.imageMessage || x.videoMessage || x.audioMessage || x.stickerMessage || x.documentMessage;
    return Number(m?.fileLength || 0);
}
function adDropMedia(entry) {
    if (!entry) return;
    if (entry.buffer) { adBytes -= entry.buffer.length; entry.buffer = null; }
    entry.dropped = true;
}
// Remove an entry but keep its already-downloaded buffer for one last send.
function adTake(map, id) {
    const entry = map.get(id);
    if (!entry) return null;
    if (entry.buffer) adBytes -= entry.buffer.length;
    entry.dropped = true;
    map.delete(id);
    return entry;
}
function adEvictMedia() {
    while (adBytes > AD_BYTES_MAX) {
        let oldest = null;
        for (const map of [adCache, mdCache]) {
            for (const entry of map.values()) {
                if (!entry.buffer) continue;
                if (!oldest || entry.time < oldest.time) oldest = entry;
            }
        }
        if (!oldest) break;
        console.log(`${TAG} Anti-delete media cache full; dropping the oldest media`);
        adDropMedia(oldest);
    }
}
// Download small media as soon as it arrives, while WhatsApp still hosts it.
// Limit concurrent media downloads. Without this a burst of incoming media
// can start dozens of 45s downloads at once and push RSS over the PM2 cap.
const AD_MAX_DOWNLOADS = 4;
let adActiveDownloads = 0;
const adDownloadQueue = [];
function adRunDownload(entry) {
    if (!entry || entry.dropped) return;
    if (adActiveDownloads >= AD_MAX_DOWNLOADS) {
        if (adDownloadQueue.length < 50) adDownloadQueue.push(entry);
        return;
    }
    adActiveDownloads++;
    entry.prefetching = true;
    adDownloadCtx({ key: entry.key, message: entry.message }, 20000)
        .then(buf => {
            if (entry.dropped || !buf || !buf.length || buf.length > AD_ITEM_MAX) return;
            entry.buffer = buf;
            adBytes += buf.length;
            adEvictMedia();
        })
        .catch(() => {})
        .finally(() => {
            entry.prefetching = false;
            adActiveDownloads--;
            const next = adDownloadQueue.shift();
            if (next) adRunDownload(next);
        });
}
function adPrefetch(entry) {
    if (!entry || entry.prefetching || entry.dropped) return;
    if (!mediaRecoveryOn()) return;
    if (!['photo', 'video', 'audio', 'sticker'].includes(entry.kind)) return;
    // View-once and revoked messages can arrive with an empty mediaKey.
    // Trying to download them only produces "Cannot derive from empty media key"
    // floods in the error log. Skip them; viewOnceCapture handles view-once media.
    const m0 = adWrap(entry.message);
    const media0 = m0.imageMessage || m0.videoMessage || m0.audioMessage || m0.stickerMessage;
    if (!media0 || !media0.mediaKey || !media0.mediaKey.length) return;
    const size = adFileSize(entry.message);
    if (size && size > AD_ITEM_MAX) return;
    adRunDownload(entry);
}
function adRemember(msg, info, participant, force) {
    if (!antiDeleteOn() && !force) return;
    const sid = String(msg?.key?.id || '');
    if (!sid) return;
    const entry = adStore(adCache, sid, {
        key: msg.key,
        message: msg.message,
        kind: info?.kind || 'status',
        caption: String(info?.caption || '').slice(0, 1000),
        from: adPhone(participant),
        participant: participant || '',
        time: Date.now()
    });
    // Mirror statuses to disk so a like/delete still resolves after a restart.
    if (msg.key?.remoteJid === 'status@broadcast') adDiskPersist(entry);
    if (!adHasViewOnce(msg)) adPrefetch(entry);
}

// ---------- Persistent status cache (24h) ----------
// The status cache above lives in RAM and is wiped on every restart, which is
// why liking a status only worked when the bot had seen it since boot. Mirror
// the metadata to disk so a liked (or later deleted) status can still be
// recovered. Media bytes are NOT stored: only the key + message needed to
// re-download, so a busy account uses a couple of MB at most.
const AD_DISK_DIR = path.join(DATA_DIR, 'status-cache');
const AD_DISK_MAX_BYTES = 6 * 1024 * 1024;   // hard cap per client, all shards
const AD_DISK_LINE_MAX = 48 * 1024;          // never write one line bigger than this
const AD_DISK_KEEP_MS = AD_TTL + 60 * 60 * 1000; // one extra hour of slack
const AD_DISK_STRIP = new Set([
    'jpegThumbnail', 'streamingSidecar', 'contextInfo',
    'messageContextInfo', 'thumbnail', 'thumbnailBytes', 'waveform'
]);

function adDiskFile(ms) {
    return path.join(AD_DISK_DIR, 'status-' + dayKey(new Date(ms || Date.now())) + '.jsonl');
}
function adDiskShards() {
    try {
        return fs.readdirSync(AD_DISK_DIR)
            .filter(f => f.startsWith('status-') && f.endsWith('.jsonl'))
            .sort();
    } catch { return []; }
}
function adDiskSize() {
    let total = 0;
    for (const f of adDiskShards()) {
        try { total += fs.statSync(path.join(AD_DISK_DIR, f)).size; } catch { }
    }
    return total;
}
// Drop shards older than the retention window, then oldest-first until the cap.
function adDiskPrune() {
    const cut = Date.now() - AD_DISK_KEEP_MS;
    const kept = [];
    for (const f of adDiskShards()) {
        const full = path.join(AD_DISK_DIR, f);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.mtimeMs < cut) {
            try { fs.unlinkSync(full); } catch { }
            continue;
        }
        kept.push({ full, mtime: st.mtimeMs, size: st.size });
    }
    kept.sort((a, b) => a.mtime - b.mtime);
    let total = kept.reduce((n, x) => n + x.size, 0);
    for (const x of kept) {
        if (total <= AD_DISK_MAX_BYTES) break;
        try { fs.unlinkSync(x.full); total -= x.size; } catch { }
    }
}
function adDiskTrimMessage(message) {
    try {
        return JSON.parse(JSON.stringify(message || {}, (k, v) => AD_DISK_STRIP.has(k) ? undefined : v));
    } catch { return null; }
}
function adDiskPersist(entry) {
    try {
        if (!entry?.key?.id) return false;
        fs.mkdirSync(AD_DISK_DIR, { recursive: true });
        const row = {
            k: entry.key,
            m: adDiskTrimMessage(entry.message),
            t: entry.kind || 'status',
            c: entry.caption || '',
            f: entry.from || '',
            p: entry.participant || '',
            ts: Number(entry.time) || Date.now()
        };
        let line = JSON.stringify(row);
        if (line.length > AD_DISK_LINE_MAX) {
            row.m = null; // keep the text record even if the envelope is huge
            line = JSON.stringify(row);
            if (line.length > AD_DISK_LINE_MAX) return false;
        }
        if (adDiskSize() > AD_DISK_MAX_BYTES) {
            adDiskPrune();
            if (adDiskSize() > AD_DISK_MAX_BYTES) return false;
        }
        fs.appendFileSync(adDiskFile(row.ts), line + '\n');
        return true;
    } catch (err) {
        console.error(`${TAG} Status cache write failed: ${err?.message || err}`);
        return false;
    }
}
function adDiskLoad() {
    try {
        const cut = Date.now() - AD_DISK_KEEP_MS;
        const rows = new Map();
        for (const f of adDiskShards()) {
            let text = '';
            try { text = fs.readFileSync(path.join(AD_DISK_DIR, f), 'utf8'); } catch { continue; }
            for (const line of text.split('\n')) {
                if (!line) continue;
                let row;
                try { row = JSON.parse(line); } catch { continue; } // tolerate a torn last line
                const id = String(row?.k?.id || '');
                if (!id || !(Number(row.ts) > cut)) continue;
                rows.set(id, row); // later shard wins
            }
        }
        // Insert oldest first so adStore's size cap drops the oldest entries.
        const ordered = [...rows.entries()].sort((a, b) => (Number(a[1].ts) || 0) - (Number(b[1].ts) || 0));
        let loaded = 0;
        for (const [id, row] of ordered) {
            if (adCache.has(id)) continue;
            adStore(adCache, id, {
                key: row.k,
                message: row.m || null,
                kind: row.t || 'status',
                caption: row.c || '',
                from: row.f || '',
                participant: row.p || '',
                time: Number(row.ts) || Date.now(),
                restored: true
            });
            loaded++;
        }
        adDiskPrune();
        if (loaded) console.log(`${TAG} Restored ${loaded} cached status(es) from disk`);
        return loaded;
    } catch (err) {
        console.error(`${TAG} Status cache load failed: ${err?.message || err}`);
        return 0;
    }
}
adDiskLoad();
function mdRemember(msg) {
    if (!antiDeleteOn() || !msg?.message || !msg?.key?.id) return;
    if (msg.key.fromMe || isSelfChat(msg.key.remoteJid)) return;
    const viewOnce = adHasViewOnce(msg);
    const d = adDescribe(msg.message);
    if (d.kind === 'other') return;
    const sender = msg.key.senderPn || msg.key.participantPn || msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
    const name = String(msg.pushName || '').trim();
    const entry = adStore(mdCache, msg.key.id, {
        key: msg.key,
        message: msg.message,
        kind: d.kind,
        caption: String(d.caption || '').slice(0, 1000),
        viewOnce: viewOnce,
        from: name ? name + ' (' + adPhone(sender) + ')' : adPhone(sender),
        group: String(msg.key.remoteJid || '').endsWith('@g.us') ? 'Group ' + bare(msg.key.remoteJid) : '',
        time: Date.now()
    });
    if (!viewOnce) adPrefetch(entry);
}

// Download the cached media and send it to the owner's own chat.
async function adSendMedia(entry, text) {
    const x = adWrap(entry.message);
    // A revoked text/status entry has no media to download. Treat it as a
    // no-op instead of throwing "message is not a media message".
    if (!x.imageMessage && !x.videoMessage && !x.audioMessage &&
        !x.stickerMessage && !x.documentMessage) {
        return { ok: false, reason: 'nonmedia' };
    }
    let buf = entry.buffer;
    if (!buf) {
        try {
            buf = await adDownloadCtx({ key: entry.key, message: entry.message }, 45000);
        } catch (err) {
            console.error(`${TAG} Anti-delete download failed: ${err?.message || err}`);
            return { ok: false, reason: 'download' };
        }
    }
    if (!buf || !buf.length) return { ok: false, reason: 'empty' };
    if (buf.length > 16 * 1024 * 1024) {
        await reply(text + '\n\n(The file was too large to copy.)');
        return { ok: true };
    }
    const target = selfJid();
    try {
        if (x.imageMessage) {
            await withTimeout(sock.sendMessage(target, {
                image: buf, caption: text, mimetype: x.imageMessage.mimetype || 'image/jpeg'
            }), 90000);
        } else if (x.videoMessage) {
            await withTimeout(sock.sendMessage(target, {
                video: buf, caption: text, mimetype: x.videoMessage.mimetype || 'video/mp4'
            }), 90000);
        } else if (x.audioMessage) {
            await withTimeout(sock.sendMessage(target, {
                audio: buf, mimetype: x.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: false
            }), 90000);
            await reply(text);
        } else if (x.documentMessage) {
            await withTimeout(sock.sendMessage(target, {
                document: buf, fileName: x.documentMessage.fileName || 'file',
                mimetype: x.documentMessage.mimetype || 'application/octet-stream', caption: text
            }), 90000);
        } else if (x.stickerMessage) {
            await withTimeout(sock.sendMessage(target, { sticker: buf }), 90000);
            await reply(text);
        } else {
            return { ok: false, reason: 'unsupported' };
        }
        return { ok: true };
    } catch (err) {
        console.error(`${TAG} Anti-delete forward failed: ${err?.message || err}`);
        return { ok: false, reason: 'send' };
    }
}

// Save one specific status when the owner reacts to it with a heart/like.
async function statusLikeCapture(msg, retry) {
    if (msg?.key?.remoteJid !== 'status@broadcast') return false;
    const r = msg.message?.reactionMessage;
    if (!r?.key?.id) return false;
    const reaction = String(r.text || '');
    if (!LIKE_REACTIONS.has(reaction)) return false;

    const id = String(r.key.id);
    if (!retry && (statusLikeSeen.has(id) || statusLikePending.has(id))) return false;
    if (retry) statusLikePending.delete(id);

    const entry = adCache.get(id);
    if (!entry) {
        // The status may still be arriving, or the bot restarted and is still
        // restoring the cache. Retry once before giving up.
        if (!retry) {
            statusLikePending.add(id);
            if (statusLikePending.size > 200) statusLikePending.delete(statusLikePending.values().next().value);
            setTimeout(() => {
                statusLikeCapture(msg, true).catch(err =>
                    console.error(`${TAG} Liked status retry failed: ${err?.message || err}`));
            }, 5000);
            return false;
        }
        statusLikeSeen.add(id);
        if (statusLikeSeen.size > 500) statusLikeSeen.delete(statusLikeSeen.values().next().value);
        console.log(`${TAG} Liked status ${id.slice(-8)} is not available (no cached copy)`);
        return false;
    }
    statusLikeSeen.add(id);
    if (statusLikeSeen.size > 500) statusLikeSeen.delete(statusLikeSeen.values().next().value);

    const lines = ['❤️ Liked status saved', '', 'From: ' + entry.from, 'At: ' + adTime(entry.time)];
    if (entry.caption) lines.push('', entry.caption);
    const text = lines.join('\n');

    if (entry.kind !== 'text' && entry.key && entry.message && mediaRecoveryOn()) {
        const result = await adSendMedia({ key: entry.key, message: entry.message, buffer: entry.buffer }, text);
        if (!result.ok) await reply(text + '\n\n(The media could not be downloaded.)');
    } else {
        await reply(text);
    }
    console.log(`${TAG} Liked status from ${entry.from} saved to owner`);
    return true;
}

async function adForward(entry, isStatus) {
    const title = isStatus ? '🗑️ Deleted status' : '🗑️ Deleted message';
    const lines = [title, '', 'From: ' + entry.from, 'At: ' + adTime(entry.time)];
    if (entry.group) lines.push('Chat: ' + entry.group);
    const what = entry.caption
        ? entry.caption
        : (entry.kind === 'text' ? '(the message was empty)' : '(' + entry.kind + ', no caption)');
    lines.push('', what);
    if (isStatus) lines.push('', 'The sender deleted this status after posting it.');
    const text = lines.join('\n');
    let sent = false;
    if (entry.kind !== 'text' && entry.key && entry.message && mediaRecoveryOn()) {
        const result = await adSendMedia(entry, text);
        sent = result.ok;
    }
    if (!sent) await reply(text);
}

async function adHandleRevoke(msg) {
    try {
        const revokedId = msg.message?.protocolMessage?.key?.id;
        if (!revokedId) return;
        const entry = adTake(adCache, revokedId);
        if (!entry) return;
        console.log(`${TAG} Status deleted by ${entry.from}; forwarding copy to owner`);
        await adForward(entry, true);
    } catch (err) {
        console.error(`${TAG} Status anti-delete failed: ${err?.message || err}`);
    }
}
async function mdHandleRevoke(msg) {
    try {
        const revokedId = msg.message?.protocolMessage?.key?.id;
        if (!revokedId) return;
        const entry = adTake(mdCache, revokedId);
        if (!entry) return;
        console.log(`${TAG} Message ${revokedId.slice(-6)} deleted; forwarding copy to owner`);
        await adForward(entry, false);
    } catch (err) {
        console.error(`${TAG} Message anti-delete failed: ${err?.message || err}`);
    }
}

// VIEW-ONCE (premium): save the photo/video/audio before it disappears.
async function viewOnceCapture(msg, isRetry) {
    if (!viewOnceOn() || !msg?.message || !msg?.key?.id) return false;

    const id = String(msg.key.id);
    if (!isRetry && voSeen.has(id)) return false;

    // Only handle reasonably fresh media. This covers messages replayed after
    // a reconnect without trying to fetch URLs that expired hours ago.
    const rawTs = msg.messageTimestamp;
    const msgTs = rawTs && typeof rawTs.toNumber === 'function' ? rawTs.toNumber() : Number(rawTs || 0);
    if (msgTs && Math.floor(Date.now() / 1000) - msgTs > 30 * 60) return false;

    const x = adWrap(msg.message);
    const inner = x.imageMessage || x.videoMessage || x.audioMessage;
    if (!inner || !adHasViewOnce(msg)) return false;

    const sender = msg.key.senderPn || msg.key.participantPn || msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
    const name = String(msg.pushName || '').trim();
    const lines = ['👁️ View-once opened', '', 'From: ' + (name || adPhone(sender)), 'At: ' + adTime(Date.now())];
    if (inner.caption) lines.push('', inner.caption);
    const text = lines.join('\n');

    const result = await adSendMedia({ key: msg.key, message: msg.message, buffer: null }, text);
    const ok = result.ok;
    voSeen.add(id);
    if (voSeen.size > 500) voSeen.delete(voSeen.values().next().value);

    if (!ok) {
        const canRetry = result.reason === 'download' || result.reason === 'empty';
        const tries = isRetry ? (voRetries.get(id) || 0) : 0;
        if (canRetry && tries < VO_MAX_RETRIES) {
            voRetries.set(id, tries + 1);
            setTimeout(() => {
                viewOnceCapture(msg, true).catch(err =>
                    console.error(`${TAG} View-once retry failed: ${err?.message || err}`));
            }, VO_RETRY_DELAY * (tries + 1));
            console.log(`${TAG} View-once from ${adPhone(sender)} could not be downloaded yet; retrying in ${VO_RETRY_DELAY / 1000}s`);
            return false;
        }
        voRetries.delete(id);
        if (result.reason === 'download' || result.reason === 'empty') {
            await reply(text + '\n\n(The media could not be downloaded.)');
        } else if (result.reason === 'send') {
            await reply(text);
        }
        console.log(`${TAG} View-once from ${adPhone(sender)} was not copied (${result.reason})`);
        return true;
    }

    voRetries.delete(id);
    console.log(`${TAG} View-once from ${adPhone(sender)} forwarded to owner`);
    return true;
}

// Drop cached copies after a day so memory stays small.
setInterval(() => {
    const cut = Date.now() - AD_TTL;
    for (const [k, v] of adCache) if (v.time < cut) { adDropMedia(v); adCache.delete(k); }
    for (const [k, v] of mdCache) if (v.time < cut) { adDropMedia(v); mdCache.delete(k); }
    adDiskPrune();
}, 10 * 60 * 1000);

// CHANGELOG: bump FEATURE_VERSION and add an entry whenever you add a feature. Each client gets
// told once, the first time their bot connects after the update.
const FEATURE_VERSION = 2;
const CHANGELOG = [
    { v: 1, text: '🆕 New: !online, !fake typing/recording, !antidelete, !theme, !smart, and twice-daily summaries at 8am and 8pm.' },
    { v: 2, text: '🆕 Anti-delete now covers messages and statuses: deleted content is copied into your own chat. Premium clients can also save view-once photos and videos (!viewonce).' }
];
async function announceNewFeatures() {
    try {
        const seen = settings.featureVersion || 0;
        const entries = CHANGELOG.filter(c => c.v > seen);
        if (!entries.length) return;
        await reply(entries.map(c => c.text).join('\n\n'));
        settings.featureVersion = FEATURE_VERSION;
        saveSettings();
    } catch (err) {
        console.error(`${TAG} Changelog announce failed: ${err?.message || err}`);
    }
}

// REFERRALS: each client gets a permanent code. New signups who mention it reward the referrer.
const REFCODES_DIR = path.join(__dirname, 'refcodes');
function refGenerateCode() {
    const base = NAME.replace(/[^A-Za-z]/g, '').slice(0, 4).toUpperCase() || 'USER';
    const num = Math.floor(1000 + Math.random() * 9000);
    return base + num;
}
function refEnsureCode() {
    if (settings.refCode) return settings.refCode;
    let code;
    for (let i = 0; i < 20; i++) {
        code = refGenerateCode();
        if (!fs.existsSync(path.join(REFCODES_DIR, code))) break;
    }
    settings.refCode = code;
    saveSettings();
    try {
        fs.mkdirSync(REFCODES_DIR, { recursive: true });
        fs.writeFileSync(path.join(REFCODES_DIR, code), NAME);
    } catch {}
    return code;
}

// FONT STYLES: Unicode lookalike characters, Latin a-z/A-Z/0-9 only. Emojis, spaces, punctuation
// and non-Latin names pass through unchanged. Default is 'bold' unless a client sets !font off.
const FONT_MAPS = {
    bold:       { a: 0x1D41A, A: 0x1D400, 0: 0x1D7CE },
    italic:     { a: 0x1D44E, A: 0x1D434, 0: null },
    bolditalic: { a: 0x1D482, A: 0x1D468, 0: null },
    script:     { a: 0x1D4B6, A: 0x1D49C, 0: null },
    typewriter: { a: 0x1D68A, A: 0x1D670, 0: 0x1D7F6 },
    fraktur:    { a: 0x1D586, A: 0x1D56C, 0: null }
};
const SMALLCAPS_MAP = { a:'ᴀ',b:'ʙ',c:'ᴄ',d:'ᴅ',e:'ᴇ',f:'ꜰ',g:'ɢ',h:'ʜ',i:'ɪ',j:'ᴊ',k:'ᴋ',l:'ʟ',m:'ᴍ',n:'ɴ',o:'ᴏ',p:'ᴘ',q:'ǫ',r:'ʀ',s:'ꜱ',t:'ᴛ',u:'ᴜ',v:'ᴠ',w:'ᴡ',x:'x',y:'ʏ',z:'ᴢ' };
const FONT_NAMES_WELL_SUPPORTED = ['bold', 'italic', 'bolditalic', 'script', 'typewriter', 'smallcaps'];
const FONT_NAMES_MAY_NOT_SHOW = ['fraktur'];
const FONT_NAMES_ALL = [...FONT_NAMES_WELL_SUPPORTED, ...FONT_NAMES_MAY_NOT_SHOW];
const DEFAULT_FONT = 'italic';

function applyFont(text, style) {
    if (!style || style === 'off' || style === 'plain') return text;
    if (style === 'smallcaps') {
        return [...text].map(ch => {
            const lower = ch.toLowerCase();
            return SMALLCAPS_MAP[lower] ? (ch === lower ? SMALLCAPS_MAP[lower] : SMALLCAPS_MAP[lower].toUpperCase()) : ch;
        }).join("");
    }
    const map = FONT_MAPS[style];
    if (!map) return text;
    return [...text].map(ch => {
        const code = ch.charCodeAt(0);
        if (ch >= 'a' && ch <= 'z') return String.fromCodePoint(map.a + (code - 97));
        if (ch >= 'A' && ch <= 'Z') return String.fromCodePoint(map.A + (code - 65));
        if (ch >= '0' && ch <= '9' && map['0']) return String.fromCodePoint(map['0'] + (code - 48));
        return ch;
    }).join("");
}
function clientFont(text) {
    const style = settings.font === undefined ? DEFAULT_FONT : settings.font;
    return applyFont(text, style);
}

// CALL-REJECT: off by default. Modes: off, all, except (allowlist), only (blocklist), with optional day/time window.
function callRejectActive() {
    const cr = settings.callReject;
    if (!cr || cr.mode === 'off') return false;
    if (cr.day && cr.day !== 'all') {
        const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: TZ });
        if (today.toLowerCase() !== cr.day.toLowerCase()) return false;
    }
    if (cr.from != null && cr.to != null) {
        const h = hourNow();
        const inWindow = cr.from < cr.to ? (h >= cr.from && h < cr.to) : (h >= cr.from || h < cr.to);
        if (!inWindow) return false;
    }
    return true;
}
function shouldRejectCall(callerId) {
    if (!callRejectActive()) return false;
    const cr = settings.callReject;
    const id = bare(callerId);
    if (cr.mode === 'all') return true;
    if (cr.mode === 'only') return (cr.numbers || []).includes(id);
    if (cr.mode === 'except') return !(cr.numbers || []).includes(id);
    return false;
}

const inFlight = new Set();
async function processStatus({ msg, participant }) {
    const contact = participant.split('@')[0];
    const sid = String(msg.key.id || "");
    if (!sid || inFlight.has(sid)) return;
    inFlight.add(sid);
    const label = `${contact} #${sid.slice(-6)}`;

    try {
        console.log(`${TAG} Started: ${label}`);
        const statusTarget = statusRecipientJid(msg.key) || participant;
        await withTimeout(sock.readMessages([{ ...msg.key, participant: statusTarget }]));

        const info = ctxInfo(msg);
        const smart = ctxSmartOn();
        let ai = null;
        let sensitive = CTX_SENSITIVE.test(info.caption) || CTX_SENSITIVE_EMOJI.test(info.caption);

        if (!sensitive && smart) {
            ai = await Promise.race([ctxAskAI(msg, info), wait(3500).then(() => null)]);
            if (ai && ai.sensitive) sensitive = true;
        }

        const first = ctxFirstName(msg.pushName);
        console.log(`${TAG} ${label} context: type=${info.kind} category=${ai ? ai.category : 'unknown'} smart=${smart ? 'on' : 'off'} name=${first || 'none'}${sensitive ? ' SENSITIVE' : ""}`);

        // Sad or serious posts: one caring reaction only, no signature, no credit.
        if (sensitive) {
            const text = ai && ai.sensitive && ai.line ? ai.line : 'Pole sana 🙏';
            await withTimeout(
                sock.sendMessage('status@broadcast',
                    { react: { text: '🙏' + spaceAfter('') + text, key: msg.key } },
                    { statusJidList: [statusTarget] })
            );
            bump('reactions');
            bump('reacted');
            console.log(`${TAG} ${label} sensitive post: sent a single caring reaction`);
            return;
        }

        const emojiPool = settings.emojis && settings.emojis.length ? settings.emojis :
            CUTE_POOL;
        const emojis = shuffleArr(emojiPool);

        const recent = ctxRecent.get(contact) || [];
        const usedNow = [];
        const pickNew = (pool) => {
            const avoid = new Set([...recent, ...usedNow]);
            const fresh = pool.filter(x => !avoid.has(x));
            const line = pickRandom(fresh.length ? fresh : pool);
            usedNow.push(line); recent.push(line);
            return line;
        };
        const wishPool = (typeof THEMES !== 'undefined' && settings.theme && THEMES[settings.theme]) ? THEMES[settings.theme] : WISH_POOL;
        const fillName = (t) => first ? t.replace('{n}', first) : t.replace(' {n}', "");
        const greetings = [...GREET_SLOTS[slotNow()], ...GREET_ANY].map(fillName);

        const plan = clientPlan();
        const premiumPlan = plan === 'premium';
        const showCredit = settings.credit !== false;
        const sigPart = settings.sigEmoji || "";
        // On Premium the Ceskar ad rides as a small signature on every reaction.
        const creditSig = showCredit ? CREDIT_EMOJI + sigPart : sigPart;
        const sigFor = (i) => (premiumPlan && showCredit) ? creditSig : sigPart;
        let rawLines;
        if (premiumPlan) {
            // 1 automatic line + 3 editable lines + the final AI line.
            rawLines = [
                pickNew(wishPool),
                settings.text4 || settings.sayHi || pickNew(wishPool),
                settings.text5 || pickNew(greetings),
                settings.text6 || pickNew(dayTimePool()),
                (ai && ai.line) ? ai.line : pickNew(dayTimePool())
            ];
        } else if (plan === 'standard') {
            // 2 automatic lines + the ad + 2 editable lines.
            rawLines = [
                pickNew(wishPool),
                pickNew(greetings),
                showCredit ? CREDIT_TEXT : pickNew(wishPool),
                settings.text4 || settings.sayHi || pickNew(wishPool),
                settings.text5 || pickNew(dayTimePool())
            ];
        } else {
            // Basic: 2 automatic lines + the ad. Nothing editable.
            rawLines = [
                pickNew(wishPool),
                pickNew(greetings),
                showCredit ? CREDIT_TEXT : pickNew(wishPool)
            ];
        }
        const adSlot = plan === 'premium' ? -1 : 2;
        const lines = rawLines.map((t, idx) => (idx === adSlot && showCredit) ? applyFont(t, 'fraktur') : clientFont(t));

        while (recent.length > 40) recent.shift();
        ctxRecent.set(contact, recent);
        if (ctxRecent.size > 2000) ctxRecent.delete(ctxRecent.keys().next().value);
        const count = Math.max(1, Math.min(5, typeof planReactions === 'function' ? planReactions() : 5));

        for (let i = 0; i < count; i++) {
            const emoji = emojis[i % emojis.length];
            await withTimeout(
                sock.sendMessage('status@broadcast',
                    { react: { text: emoji + sigFor(i) + spaceAfter(sigFor(i)) + lines[i], key: msg.key } },
                    { statusJidList: [participant] })
            );
            bump('reactions');
            console.log(`${TAG} ${label} reaction ${i + 1}/${count}: ${emoji}${sigFor(i)} ${lines[i]}`);
            if (i < count - 1) await wait(reactionDelayMs());
        }
        bump('reacted');
        stats.contacts = stats.contacts || {};
        stats.contacts[contact] = (stats.contacts[contact] || 0) + 1;
        saveStats();
        console.log(`${TAG} Done: ${label}`);
    } catch (err) {
        bump('failed');
        console.error(`${TAG} Failed: ${label} (${err?.message || 'unknown error'})`);
    } finally {
        inFlight.delete(sid);
    }
}

function drainStatusQueue() {
    while (activeStatuses < MAX_CONCURRENT_STATUSES && pendingStatuses.length > 0) {
        const job = pendingStatuses.shift();

        const rawTs = job.msg.messageTimestamp;
        const jobTs = rawTs && typeof rawTs.toNumber === 'function' ? rawTs.toNumber() : Number(rawTs || 0);
        const ageSec = Math.floor(Date.now() / 1000) - jobTs;
        if (jobTs && ageSec > MAX_STATUS_AGE_SEC) {
            console.log('Skipped old status (' + Math.round(ageSec / 60) + ' min old)');
            if (typeof bump === 'function') bump('skipped');
            continue;
        }

        activeStatuses++;
        processStatus(job).finally(() => {
            activeStatuses--;
            drainStatusQueue();
        });
    }
}

function onStatus(msg) {
    const participant = statusRecipientJid(msg.key) || msg.key.participant;
    if (!participant) return;
    if (isSuspended(NAME)) return;

    // Fail closed: no readable expiry file means no service.
    if (expiryState().expired) return;

    // Cache it now, even if the bot is paused, so a later delete can be forwarded.
    try { adRemember(msg, ctxInfo(msg), msg.key.participantPn || msg.key.participantAlt || participant, true); } catch { }

    // ECHO-GUARD: never react to reactions, edits, deletes, or your own account's messages.
    const mkeys = Object.keys(msg.message || {});
    const NOT_A_STATUS = ['reactionMessage', 'protocolMessage', 'pollUpdateMessage', 'editedMessage', 'keepInChatMessage', 'encReactionMessage'];
    if (mkeys.some(k => NOT_A_STATUS.includes(k))) { echoIgnored++; return; }
    const myIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(bare);
    const senderIds = [participant, msg.key.participantAlt, msg.key.participantPn].filter(Boolean).map(bare);
    if (senderIds.some(x => myIds.includes(x))) { echoIgnored++; return; }

    const sid0 = String(msg.key.id || '');
    if (!sid0) return;
    const rawTs = msg.messageTimestamp;
    const tsv = rawTs && typeof rawTs.toNumber === 'function' ? rawTs.toNumber() : Number(rawTs || 0);
    if (!tsv || Math.floor(Date.now() / 1000) - tsv > (settings.maxAge || MAX_ARRIVAL_AGE_SEC)) { oldIgnored++; return; }
    if (seenIds.has(sid0)) return;
    seenIds.add(sid0);

    const statusId = String(msg.key.id || '');
    if (!statusId) return;
    if (queuedStatusIds.has(statusId)) return;
    queuedStatusIds.add(statusId);
    if (queuedStatusIds.size > 2000) {
        queuedStatusIds.delete(queuedStatusIds.values().next().value);
    }

    bump('seen');

    // One reaction round per contact every CONTACT_COOLDOWN_MIN minutes
    // (stops spam-posters flooding the queue). Only mark a contact after all
    // skip checks pass, so paused/quiet/blocked statuses do not burn it.
    const cKey = bare(participant);
    const cLast = lastReactAt.get(cKey) || 0;
    if (Date.now() - cLast < CONTACT_COOLDOWN_MIN * 60000) { bump('skipped'); return; }

    if (!settings.enabled) { bump('skipped'); return; }

    if (settings.pausedUntil && Date.now() < settings.pausedUntil) { bump('skipped'); return; }

    if (settings.quiet) {
        const [qa, qb] = settings.quiet;
        const h = hourNow();
        const inQuiet = qa < qb ? (h >= qa && h < qb) : (h >= qa || h < qb);
        if (inQuiet) { bump('skipped'); return; }
    }

    const ids = [participant, msg.key.participantAlt, msg.key.participantPn].filter(Boolean).map(bare);
    if (ids.some(id => settings.blocked.includes(id))) { bump('skipped'); return; }
    if (settings.vipOnly && !ids.some(id => (settings.vip || []).includes(id))) { bump('skipped'); return; }

    if (settings.dailyCap > 0) {
        const used = getDay(dayKey()).reacted + activeStatuses + pendingStatuses.length;
        if (used >= settings.dailyCap) { bump('skipped'); return; }
    }

    while (pendingStatuses.length >= MAX_QUEUE) {
        pendingStatuses.shift();
        if (typeof bump === 'function') bump('skipped');
    }
    lastReactAt.set(cKey, Date.now());
    if (lastReactAt.size > 5000) lastReactAt.delete(lastReactAt.keys().next().value);
    pendingStatuses.push({ msg, participant });
    drainStatusQueue();
}

// ---------- Connection ----------
let reconnectDelay = 5000;
let replacedCount = 0;
function scheduleReconnect(forceDelay) {
    if (reconnectTimer) return;
    const delay = forceDelay || reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 120000);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot().catch(err => {
            starting = false;
            console.error(`${TAG} Reconnect failed:`, err?.stack || err);
            scheduleReconnect();
        });
    }, delay);
}

async function startBot() {
    if (starting) return;
    starting = true;

    try {
        if (sock) {
            try { sock.ev.removeAllListeners(); } catch {}
            try { sock.end(undefined); } catch {}
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        console.log(`${TAG} Companion identity: ${ANDROID_CLASS ? 'android tablet-class' : 'web-class'}`);

        if (!state.creds.me?.id) {
            console.error(`${TAG} Not logged in. Run: bots qr ${NAME}   or   bots code ${NAME} <phone>`);
            exec(`pm2 stop bot-${NAME}`, () => process.exit(0));
            return;
        }

        let version;
        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest.version;
            console.log(`${TAG} Using WA Web version: ${version.join('.')} (latest=${latest.isLatest})`);
        } catch (err) {
            version = [2, 3000, 1037787856];
            console.error(`${TAG} Version fetch failed, using fallback ${version.join('.')}: ${err?.message || err}`);
        }

        sock = makeWASocket({
            version,
            auth: state,
            browser: ANDROID_CLASS ? ANDROID_BROWSER : Browsers.windows('Brave'),
            markOnlineOnConnect: true,
            syncFullHistory: false,
            keepAliveIntervalMs: 25000,
            getMessage: async (key) => sentStore.get(key.id),
            connectTimeoutMs: 60000,
            logger: baileysLogger()
        });

        sock.ev.on('creds.update', saveCreds);

        if (mobileCapture) {
            sock.ev.on('contacts.upsert', (contacts) => {
                try { for (const c of contacts || []) mobileCapture.captureContact(c); } catch (e) { }
            });
            sock.ev.on('contacts.update', (contacts) => {
                try { for (const c of contacts || []) mobileCapture.captureContact(c); } catch (e) { }
            });
            // On-demand subscription from the customer app produces these events.
            // Ignore echoes of this bot's own presence; only contacts matter.
            sock.ev.on('presence.update', (update) => {
                try {
                    const self = sock.user && sock.user.id ? bare(sock.user.id) : '';
                    const presences = Object.assign({}, update && update.presences);
                    if (self) {
                        for (const participant of Object.keys(presences)) {
                            if (bare(participant) === self) delete presences[participant];
                        }
                    }
                    if (!Object.keys(presences).length) return;
                    mobileCapture.capturePresence(Object.assign({}, update, { presences }));
                } catch (e) { }
            });
        }

        sock.ev.on('call', async (calls) => {
            for (const call of calls) {
                if (call.status !== 'offer') continue;
                try {
                    if (shouldRejectCall(call.from)) {
                        await sock.rejectCall(call.id, call.from);
                        console.log(`${TAG} Rejected call from ${bare(call.from)}`);
                    }
                } catch (err) { console.error(`${TAG} Call reject failed: ${err?.message || err}`); }
            }
        });

        // Never leave 'starting' stuck, and retry if the connection never opens.
        starting = false;
        clearTimeout(global.__connectTimer);
        global.__connectTimer = setTimeout(() => {
            if (!connectedSince) {
                console.log(`${TAG} Connection did not open in 90s, retrying`);
                scheduleReconnect();
            }
        }, 90000);

        // Pace every send through the limiter.
        const rawSend = sock.sendMessage.bind(sock);
        sock.sendMessage = (...args) => throttled(() => rawSend(...args)).then(r => {
            try {
                if (r?.key?.id && r.message) {
                    sentStore.set(r.key.id, r.message);
                    if (sentStore.size > 500) sentStore.delete(sentStore.keys().next().value);
                }
            } catch {}
            return r;
        });

        sock.ev.on('connection.update', update => {
            lastActivity = Date.now();
            const { connection, lastDisconnect } = update;

            if (connection === 'open') {
                starting = false;
                connectedSince = true;
                reconnectDelay = 5000;
                setTimeout(() => announceNewFeatures(), 5000);
                replacedCount = 0;
                startedAt = startedAt || Date.now();
                console.log(`${TAG} ONLINE`);
            }

            if (connection === 'close') {
                starting = false;
                connectedSince = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                console.log(`${TAG} Connection closed (code: ${code})`);

                if (code === DisconnectReason.loggedOut) {
                    try {
                        fs.mkdirSync(path.join(__dirname, 'alerts'), { recursive: true });
                        fs.writeFileSync(path.join(__dirname, 'alerts', NAME + '.txt'), 'logged out ' + new Date().toISOString());
                    } catch {}
                    console.error(`${TAG} Logged out. Stopping. Re-login with: bots remove ${NAME} then bots qr ${NAME}`);
                    exec(`pm2 stop bot-${NAME}`, () => process.exit(0));
                } else if (code === DisconnectReason.connectionReplaced) {
                    replacedCount++;
                    console.error(`${TAG} Session replaced (${replacedCount}/5). Retrying in 60s. Make sure only ONE copy uses this login.`);
                    if (replacedCount >= 5) {
                        console.error(`${TAG} Replaced 5 times in a row. Stopping.`);
                        exec(`pm2 stop bot-${NAME}`, () => process.exit(0));
                    } else {
                        scheduleReconnect(60000);
                    }
                } else {
                    scheduleReconnect();
                }
            }
        });

        sock.ev.on('messages.upsert', ({ messages, type }) => {
            lastActivity = Date.now();

            // Customer-app store: capture first, then run the unchanged reaction
            // logic. A capture failure can never stop the bot reacting.
            if (mobileCapture) {
                for (const msg of messages || []) {
                    if (!msg || !msg.message) continue;
                    try {
                        if (String(msg.key?.remoteJid || '') === 'status@broadcast') mobileCapture.captureStatus(msg);
                        else mobileCapture.captureMessage(msg, type);
                    } catch (e) { }
                }
            }

            for (const msg of messages || []) {
                if (!msg.message) {
                    continue;
                }

                // Capture view-once media before reaction/age gating. This also
                // covers 'append' deliveries after a reconnect and statuses.
                if (connectedSince) {
                    try {
                        viewOnceCapture(msg).catch(err =>
                            console.error(`${TAG} View-once capture failed: ${err?.message || err}`));
                    } catch (err) {
                        console.error(`${TAG} View-once capture failed: ${err?.message || err}`);
                    }
                }

                // Save a specific status when the owner reacts with a heart/like.
                if (connectedSince && msg.key.remoteJid === 'status@broadcast' && msg.message?.reactionMessage) {
                    statusLikeCapture(msg).catch(err =>
                        console.error(`${TAG} Liked status failed: ${err?.message || err}`));
                }

                const raw = msg.messageTimestamp;
                const ts = raw && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw || 0);
                if (!ts || ts < BOT_LAUNCH_TIME) continue; // ignore anything from before this start

                // 1) Statuses from contacts
                if (msg.key.remoteJid === 'status@broadcast') {
                    if (msg.message?.protocolMessage?.type === 0 || msg.message?.protocolMessage?.type === 'REVOKE') { adHandleRevoke(msg); continue; }
                    if (!connectedSince || type !== 'notify' || msg.key.fromMe) continue;
                    onStatus(msg);
                    continue;
                }

                // 1b) A contact deleted a normal message: forward the cached copy.
                if (msg.message?.protocolMessage && (msg.message.protocolMessage.type === 0 || msg.message.protocolMessage.type === 'REVOKE')) {
                    mdHandleRevoke(msg);
                    continue;
                }

                // 1c) Keep a short-lived copy of incoming messages, and save view-once media.
                if (connectedSince && type === 'notify' && !msg.key.fromMe) {
                    try { mdRemember(msg); } catch (err) {
                        console.error(`${TAG} Anti-delete cache failed: ${err?.message || err}`);
                    }
                }

                // FAKE-PRESENCE hook: a contact messaged this client in a private chat.
                if (connectedSince && type === 'notify' && !msg.key.fromMe && settings.fakeMode && settings.fakeMode !== 'off') {
                    const pj = msg.key.remoteJid || "";
                    const mk = Object.keys(msg.message || {});
                    const skip = mk.some(k => ['reactionMessage', 'protocolMessage', 'pollUpdateMessage', 'encReactionMessage', 'editedMessage'].includes(k));
                    const fresh = Math.floor(Date.now() / 1000) - ts < 30;
                    if (!skip && fresh && (pj.endsWith('@s.whatsapp.net') || pj.endsWith('@lid'))) fakePresence(pj);
                }

                // 2) Admin commands and button taps: only from the owner, only in their "Message yourself" chat
                if (connectedSince && msg.key.fromMe && isSelfChat(msg.key.remoteJid)) {
                    const buttonId =
                        msg.message.templateButtonReplyMessage?.selectedId ||
                        msg.message.buttonsResponseMessage?.selectedButtonId;
                    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
                    if (!buttonId && !text.startsWith('!')) continue;

                    const id = msg.key.id;
                    if (seenCommandIds.has(id)) continue;
                    seenCommandIds.add(id);
                    if (seenCommandIds.size > 500) seenCommandIds.delete(seenCommandIds.values().next().value);
                    if (isSuspended(NAME)) continue;

                    if (buttonId) {
                        handleButton(buttonId).catch(err =>
                            console.error(`${TAG} Button failed: ${err?.message || err}`));
                    } else {
                        handleCommand(text).catch(err =>
                            console.error(`${TAG} Command failed: ${err?.message || err}`));
                    }
                }
            }
        });
    } catch (err) {
        starting = false;
        console.error(`${TAG} Startup failed: ${err?.message || 'unknown error'}`);
        scheduleReconnect();
    }
}

// SELF-HEAL: restart if stuck offline, or if connected in name only.
let offlineSince = Date.now();
let pingFails = 0;
setInterval(() => {
    if (connectedSince) { offlineSince = 0; return; }
    if (!offlineSince) offlineSince = Date.now();
    if (Date.now() - offlineSince > 20 * 60 * 1000) {
        console.log(`${TAG} Offline for 20 minutes, restarting`);
        process.exit(1);
    }
}, 30 * 1000);

setInterval(async () => {
    if (!connectedSince || !sock) return;
    try {
        await withTimeout(sock.sendPresenceUpdate('available'), 20000);
        lastActivity = Date.now();
        pingFails = 0;
    } catch (err) {
        pingFails++;
        console.log(`${TAG} Ping failed (${pingFails}/3): ${err?.message || err}`);
        if (pingFails >= 3) {
            console.log(`${TAG} Connection is dead, restarting`);
            process.exit(1);
        }
    }
}, 5 * 60 * 1000);

// Uptime: count each minute the bot is connected.
setInterval(() => {
    if (!connectedSince) return;
    const d = getDay(dayKey());
    d.online = (d.online || 0) + 1;
    saveStats();
}, 60 * 1000);

// ALWAYS-ONLINE: refresh the online status every 25 seconds (unless the client turned it off).
setInterval(async () => {
    if (!connectedSince || !sock || settings.alwaysOnline === false) return;
    try { await withTimeout(sock.sendPresenceUpdate('available'), 15000); } catch {}
}, 25 * 1000);

// Watchdog: if nothing happens for 2 hours, exit so pm2 restarts the bot fresh.
setInterval(() => {
    if (Date.now() - lastActivity > WATCHDOG_LIMIT) {
        console.log(`${TAG} No activity for 2 hours, restarting`);
        process.exit(1);
    }
}, 60 * 1000);

startBot().catch(err => {
    starting = false;
    console.error(`${TAG} Fatal startup error:`, err?.stack || err);
    scheduleReconnect();
});


// ---------- Mobile reconnect signal ----------
// Reopens this bot's socket using its existing AUTH_DIR credentials.
// This does not invoke pairing or modify the authentication directory.
const MOBILE_RECONNECT_FILE = path.join(DATA_DIR, 'mobile-reconnect-request.json');
let mobileReconnectBusy = false;
let lastMobileReconnectAt = 0;

setInterval(async () => {
    if (mobileReconnectBusy || starting || !sock) return;

    let request;
    try {
        request = JSON.parse(fs.readFileSync(MOBILE_RECONNECT_FILE, 'utf8'));
    } catch {
        return;
    }

    const requestedAt = Number(request?.at);
    if (
        !request?.id ||
        !Number.isFinite(requestedAt) ||
        Date.now() - requestedAt > 120000 ||
        requestedAt > Date.now() + 30000
    ) {
        try { fs.unlinkSync(MOBILE_RECONNECT_FILE); } catch {}
        return;
    }

    if (Date.now() - lastMobileReconnectAt < 60000) {
        try { fs.unlinkSync(MOBILE_RECONNECT_FILE); } catch {}
        return;
    }

    mobileReconnectBusy = true;
    lastMobileReconnectAt = Date.now();

    try {
        fs.unlinkSync(MOBILE_RECONNECT_FILE);
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        console.log(`${TAG} Mobile requested socket reconnect; reusing saved session`);
        await startBot();
    } catch (err) {
        starting = false;
        console.error(`${TAG} Mobile reconnect failed:`, err?.message || err);
        scheduleReconnect();
    } finally {
        mobileReconnectBusy = false;
    }
}, 1500);

// ---------- Dashboard command bridge ----------
// The dashboard can ask the bot to run a read-only command and show its reply.
// Replies are captured in memory, so nothing is sent to WhatsApp.
const DASH_INBOX = path.join(DATA_DIR, 'cmd-inbox.json');
const DASH_OUTBOX = path.join(DATA_DIR, 'cmd-outbox.json');
const DASH_SAFE_COMMANDS = new Set([
    // Read-only
    'status', 'summary', 'today', 'yesterday', 'week', 'month',
    'top', 'expiry', 'ping', 'settings', 'blocked', 'reactions',
    // Curated settings changes only. Restart, reset, reconnect and trial
    // commands stay on WhatsApp or the admin dashboard.
    'on', 'off', 'pause', 'resume', 'cap', 'quiet', 'delay',
    'emojis', 'theme', 'smart', 'online', 'fake', 'antidelete',
    'viewonce', 'text4', 'text5', 'text6', 'fonts', 'sigemoji',
    'block', 'unblock', 'vacation'
]);

function writeDashReply(id, text) {
    try {
        const tmp = DASH_OUTBOX + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ id, text: String(text || ''), at: Date.now() }));
        fs.renameSync(tmp, DASH_OUTBOX);
    } catch (e) {
        console.error(`${TAG} Could not write dashboard reply: ${e.message}`);
    }
}

setInterval(async () => {
    let job;
    try { job = JSON.parse(fs.readFileSync(DASH_INBOX, 'utf8')); }
    catch { return; }
    try { fs.unlinkSync(DASH_INBOX); } catch {}
    if (!job || !job.id || typeof job.text !== 'string') return;

    const text = job.text.trim();
    const word = text.replace(/^!+/, '').split(/\s+/)[0].toLowerCase();
    if (!DASH_SAFE_COMMANDS.has(word)) {
        return writeDashReply(job.id, 'This command cannot be run from the dashboard. Copy it and send it on WhatsApp.');
    }

    dashReplyCapture = [];
    try {
        await handleCommand(text.startsWith('!') ? text : '!' + text);
    } catch (e) {
        dashReplyCapture.push('Command failed: ' + (e?.message || e));
    }
    const captured = dashReplyCapture.join('\n\n');
    dashReplyCapture = null;
    writeDashReply(job.id, captured || 'The command produced no reply.');
}, 1200);

// ---------- Verification-code delivery bridge ----------
// The dashboard hands short-lived codes to an already-connected WhatsApp bot.
// Only the dedicated verifier session and the Admin backup accept these jobs.
// Codes go straight to the customer and are never echoed to the process log.
const VERIFY_BOTS = new Set(['verifier', 'Admin']);
const VERIFY_INBOX = path.join(DATA_DIR, 'verify-inbox');
const VERIFY_OUTBOX = path.join(DATA_DIR, 'verify-outbox');

function safeVerifyError(e) {
    return String((e && e.message) || e || 'unknown error').slice(0, 160);
}

if (VERIFY_BOTS.has(NAME)) {
    try { fs.mkdirSync(VERIFY_INBOX, { recursive: true, mode: 0o700 }); } catch {}
    try { fs.mkdirSync(VERIFY_OUTBOX, { recursive: true, mode: 0o700 }); } catch {}
    try { fs.chmodSync(VERIFY_INBOX, 0o700); } catch {}
    try { fs.chmodSync(VERIFY_OUTBOX, 0o700); } catch {}

    let verifying = false;

    function writeVerifyResult(id, ok, error) {
        try {
            const file = path.join(VERIFY_OUTBOX, id + '.json');
            const tmp = file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({
                id,
                ok: !!ok,
                at: Date.now(),
                error: error || ''
            }), { mode: 0o600 });
            fs.renameSync(tmp, file);
        } catch (e) {
            console.error(`${TAG} Could not write verification result: ${e.message}`);
        }
    }

    setInterval(async () => {
        if (verifying || !connectedSince || !sock || !sock.user) return;
        let files = [];
        try {
            files = fs.readdirSync(VERIFY_INBOX)
                .filter(f => /^[a-f0-9]{16}\.json$/.test(f))
                .sort();
        } catch { return; }
        if (!files.length) return;

        verifying = true;
        const id = files[0].slice(0, -5);
        const file = path.join(VERIFY_INBOX, files[0]);
        const claim = file + '.processing';
        try { fs.renameSync(file, claim); }
        catch { verifying = false; return; }

        try {
            const job = JSON.parse(fs.readFileSync(claim, 'utf8'));
            const valid = job && job.id === id &&
                /^\d{10,15}$/.test(job.phone || '') &&
                typeof job.message === 'string' && job.message.length > 0 && job.message.length <= 500 &&
                Number.isFinite(job.expiresAt) && job.expiresAt > Date.now();
            if (!valid) {
                writeVerifyResult(id, false, 'invalid-or-expired');
            } else {
                const jid = job.phone + '@s.whatsapp.net';
                try {
                    await withTimeout(sock.sendMessage(jid, { text: job.message }), 20000);
                    writeVerifyResult(id, true);
                    console.log(`${TAG} Verification code delivered`);
                } catch (e) {
                    writeVerifyResult(id, false, safeVerifyError(e));
                }
            }
        } catch (e) {
            writeVerifyResult(id, false, safeVerifyError(e));
        } finally {
            try { fs.unlinkSync(claim); } catch {}
            verifying = false;
        }
    }, 1200);
}

// ---------- Mobile settings apply channel ----------
// Additive block. Lets the dashboard / Android API change this client's
// settings while the process is running. Every change is validated against
// settings-schema.js and is scoped to this client's data directory only.
try {
    const settingsSchema = require('./settings-schema.js');
    const { createApplier } = require('./settings-apply.js');
    const settingsApplier = createApplier({
        dataDir: DATA_DIR,
        schema: settingsSchema,
        getSettings: () => settings,
        saveSettings,
        getContext: () => ({ plan: clientPlan(), hasAI: !!CTX_KEY })
    });
    settingsApplier.start(1200);
    console.log(`${TAG} Settings apply channel ready`);
} catch (e) {
    console.error(`${TAG} Settings apply channel unavailable: ${(e && e.message) || e}`);
}

// ---------- Customer-app outgoing message channel ----------
// The app stages a short-lived job; this bot is the only process that calls
// Baileys sendMessage for it, then writes a receipt so the API can tell the
// truth about whether WhatsApp accepted the message.
try {
    const { createMessenger } = require('./mobile-messenger.js');
    const customerMessenger = createMessenger({
        name: NAME,
        dataDir: DATA_DIR,
        getSocket: () => sock,
        isConnected: () => !!connectedSince && !!sock && !!sock.user,
        capture: mobileCapture
    });
    customerMessenger.start(700);
    console.log(`${TAG} Customer-app send channel ready`);
} catch (e) {
    console.error(`${TAG} Customer-app send channel unavailable: ${(e && e.message) || e}`);
}
