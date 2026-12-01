'use strict';
/**
 * CESKODE customer-app outgoing-message channel.
 *
 * The dashboard stages messages here; this module is the only place that
 * calls Baileys sendMessage for them. It mirrors the proven settings apply
 * channel: short-lived inbox job, claimed once, result written to an outbox
 * receipt, no shell, no PM2, no auth-file access.
 *
 * Protocol (per client):
 *   data/<NAME>/mobile-send-inbox/<id>.json   { id, type?, jid, text?, presence?, expiresAt, source }
 *   data/<NAME>/mobile-send-outbox/<id>.json  { id, ok, msgId?, ts?, at, error }
 *
 * `type` defaults to `send`. `presence_subscribe` calls sock.presenceSubscribe(jid)
 * and `presence_update` calls sock.sendPresenceUpdate(presence, jid).
 */

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-f0-9]{16}$/;
const MAX_TEXT = 4096;
const SEND_TIMEOUT_MS = 20000;
const PRESENCE_TIMEOUT_MS = 10000;

function ensureDir(dir) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { }
    try { fs.chmodSync(dir, 0o700); } catch (e) { }
}

function writeJsonAtomic(file, value) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { return null; }
}

function validJid(jid) {
    return typeof jid === 'string' && /^[0-9a-zA-Z@.\-_:]{1,100}$/.test(jid) &&
        /@(?:s\.whatsapp\.net|hosted|lid|hosted\.lid|g\.us)$/.test(jid) &&
        jid !== 'status@broadcast';
}

function withTimeout(promise, ms) {
    let timer;
    const guard = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('WhatsApp send timed out')), ms);
    });
    return Promise.race([promise, guard]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

function createMessenger(options) {
    const opts = options || {};
    const dataDir = opts.dataDir;
    const getSocket = opts.getSocket;
    const isConnected = opts.isConnected || (() => true);
    const capture = opts.capture || null;
    const name = String(opts.name || 'bot');

    if (!dataDir || typeof getSocket !== 'function') {
        throw new Error('createMessenger needs dataDir and getSocket.');
    }

    const inbox = path.join(dataDir, 'mobile-send-inbox');
    const outbox = path.join(dataDir, 'mobile-send-outbox');
    ensureDir(inbox);
    ensureDir(outbox);

    let running = false;
    let timer = null;

    function writeReceipt(id, result) {
        try { writeJsonAtomic(path.join(outbox, id + '.json'), Object.assign({ id }, result)); }
        catch (e) { console.error(`[${name}] Could not write send receipt: ${e.message}`); }
    }

    async function sendJob(job) {
        const at = Date.now();
        if (!job || typeof job !== 'object') {
            return { ok: false, error: 'Malformed job.', at };
        }
        if (!Number.isFinite(job.expiresAt) || job.expiresAt <= at || job.expiresAt > at + 10 * 60 * 1000) {
            return { ok: false, error: 'This message request expired.', at };
        }
        if (!validJid(job.jid)) {
            return { ok: false, error: 'Invalid recipient.', at };
        }
        const text = String(job.text || '');
        if (!text.trim() || text.length > MAX_TEXT) {
            return { ok: false, error: 'Invalid message text.', at };
        }
        if (!isConnected()) {
            return { ok: false, error: 'WhatsApp is not connected.', at };
        }

        const sock = getSocket();
        if (!sock || typeof sock.sendMessage !== 'function') {
            return { ok: false, error: 'WhatsApp socket unavailable.', at };
        }

        try {
            const sent = await withTimeout(sock.sendMessage(job.jid, { text }), SEND_TIMEOUT_MS);
            const msgId = sent && sent.key && sent.key.id ? String(sent.key.id) : '';
            const ts = Date.now();

            // Best-effort capture so the outgoing message appears in the app even
            // if Baileys does not emit it back through messages.upsert.
            if (capture && typeof capture.captureMessage === 'function') {
                capture.captureMessage({
                    key: { remoteJid: job.jid, id: msgId || 'mobile-' + ts, fromMe: true },
                    message: { conversation: text },
                    messageTimestamp: Math.floor(ts / 1000)
                });
            }

            return { ok: true, msgId, ts, at: Date.now(), error: '' };
        } catch (e) {
            return {
                ok: false,
                error: String((e && e.message) || e || 'send failed').slice(0, 200),
                at: Date.now()
            };
        }
    }

    function jobGuard(job, at) {
        if (!job || typeof job !== 'object') return { ok: false, error: 'Malformed job.', at };
        if (!Number.isFinite(job.expiresAt) || job.expiresAt <= at || job.expiresAt > at + 10 * 60 * 1000) {
            return { ok: false, error: 'This request expired.', at };
        }
        if (!validJid(job.jid)) return { ok: false, error: 'Invalid chat.', at };
        if (!isConnected()) return { ok: false, error: 'WhatsApp is not connected.', at };
        return null;
    }

    /** Ask Baileys to watch a contact's presence while the app chat is open. */
    async function subscribeJob(job) {
        const at = Date.now();
        const invalid = jobGuard(job, at);
        if (invalid) return invalid;
        const sock = getSocket();
        if (!sock || typeof sock.presenceSubscribe !== 'function') {
            return { ok: false, error: 'Presence subscription unavailable.', at };
        }
        try {
            await withTimeout(sock.presenceSubscribe(job.jid), PRESENCE_TIMEOUT_MS);
            return { ok: true, at: Date.now() };
        } catch (e) {
            return {
                ok: false,
                error: String((e && e.message) || e || 'presence subscribe failed').slice(0, 200),
                at: Date.now()
            };
        }
    }

    /** Broadcast this account's typing state to the contact. */
    async function typingJob(job) {
        const at = Date.now();
        const invalid = jobGuard(job, at);
        if (invalid) return invalid;
        const presence = String(job.presence || '');
        if (presence !== 'composing' && presence !== 'paused') {
            return { ok: false, error: 'Invalid typing state.', at };
        }
        const sock = getSocket();
        if (!sock || typeof sock.sendPresenceUpdate !== 'function') {
            return { ok: false, error: 'Typing indicator unavailable.', at };
        }
        try {
            await withTimeout(sock.sendPresenceUpdate(presence, job.jid), PRESENCE_TIMEOUT_MS);
            return { ok: true, presence, at: Date.now() };
        } catch (e) {
            return {
                ok: false,
                error: String((e && e.message) || e || 'typing update failed').slice(0, 200),
                at: Date.now()
            };
        }
    }

    async function drainOnce() {
        if (running) return;
        running = true;
        try {
            let files = [];
            try {
                files = fs.readdirSync(inbox).filter((f) => /^[a-f0-9]{16}\.json$/.test(f)).sort();
            } catch (e) { return; }

            for (const file of files.slice(0, 10)) {
                const id = file.slice(0, -5);
                if (!ID_RE.test(id)) {
                    try { fs.unlinkSync(path.join(inbox, file)); } catch (e) { }
                    continue;
                }

                const claim = path.join(inbox, file + '.processing');
                try { fs.renameSync(path.join(inbox, file), claim); }
                catch (e) { continue; }

                let result;
                try {
                    const job = readJson(claim);
                    if (!job || job.id !== id) {
                        result = { ok: false, error: 'Job id mismatch.', at: Date.now() };
                    } else {
                        const type = String(job.type || 'send').toLowerCase();
                        if (type === 'presence_subscribe') result = await subscribeJob(job);
                        else if (type === 'presence_update') result = await typingJob(job);
                        else result = await sendJob(job);
                    }
                } catch (e) {
                    result = { ok: false, error: 'Job failed: ' + String(e.message || e).slice(0, 160), at: Date.now() };
                } finally {
                    try { fs.unlinkSync(claim); } catch (e) { }
                }
                writeReceipt(id, result);
            }
        } finally {
            running = false;
        }
    }

    function start(intervalMs) {
        if (timer) return;
        const every = Math.max(300, Number(intervalMs) || 700);
        timer = setInterval(() => { drainOnce().catch(() => {}); }, every);
        if (timer.unref) timer.unref();
        drainOnce().catch(() => {});
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return { start, stop, drainOnce, sendJob, inbox, outbox };
}

module.exports = { createMessenger, validJid, SEND_TIMEOUT_MS, MAX_TEXT };
