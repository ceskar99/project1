'use strict';
/**
 * Additive bridge from the running Baileys bot to the customer app store.
 *
 * It never changes reaction behaviour. Every call is guarded, and it is off
 * unless the client is listed in capture-clients.json. Media is deliberately
 * metadata-only: the server disk is already above 90% full.
 *
 * WhatsApp 7 uses opaque LIDs in many chats. The bot's auth directory holds
 * the official LID<->phone mapping files written by Baileys; this module
 * mirrors them into the app store so chats and contacts display raw numbers.
 */

const fs = require('fs');
const path = require('path');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const store = require('/home/ubuntu/dashboard/mobile-store.js');

const DB_PATH = '/home/ubuntu/dashboard/dashboard.db';
const CONFIG_PATH = '/home/ubuntu/CESKODE-CONNECT/capture-clients.json';

function configuredClients() {
    try {
        const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        if (cfg.enabled === false) return [];
        return Array.isArray(cfg.clients) ? cfg.clients.map(String) : [];
    } catch (e) { return []; }
}

function enabledFor(name) {
    if (process.env.CESKODE_MOBILE_CAPTURE === '0') return false;
    const wanted = String(name || '').toLowerCase();
    return configuredClients().some(n => n.toLowerCase() === wanted);
}

function messageTime(raw) {
    let n = raw && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw || 0);
    if (!n) return Date.now();
    if (n < 1e12) n *= 1000;
    return n;
}

function contentOf(message) {
    const empty = { type: 'text', body: null, caption: null, mime: null, size: null };
    if (!message) return empty;
    if (typeof message.conversation === 'string') {
        return Object.assign({}, empty, { body: message.conversation });
    }
    if (message.extendedTextMessage) {
        return Object.assign({}, empty, { body: message.extendedTextMessage.text || null });
    }
    for (const key of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']) {
        const media = message[key];
        if (!media) continue;
        return {
            type: key.replace('Message', ''),
            body: null,
            caption: media.caption || null,
            mime: media.mimetype || null,
            size: Number(media.fileLength) || null
        };
    }
    if (message.locationMessage) {
        return Object.assign({}, empty, { type: 'location', body: message.locationMessage.name || null });
    }
    if (message.contactMessage) {
        return Object.assign({}, empty, { type: 'contact', body: message.contactMessage.displayName || null });
    }
    if (message.reactionMessage) {
        return Object.assign({}, empty, { type: 'reaction', body: message.reactionMessage.text || null });
    }
    return empty;
}

function createCapture(name, options) {
    const opts = options || {};
    if (!opts.force && !enabledFor(name)) return null;

    const db = new Database(opts.dbPath || DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    store.init(db);

    // Prefer an exact account match; fall back to case-insensitive only when
    // there is no exact row, so a duplicate lowercase test account cannot
    // steal another account's messages.
    let account = db.prepare('SELECT id FROM clients_auth WHERE client_name = ?').get(String(name));
    if (!account) {
        account = db.prepare('SELECT id FROM clients_auth WHERE LOWER(client_name) = LOWER(?)').get(String(name));
    }
    if (!account) {
        console.warn(`[${name}] mobile capture off: no clients_auth row for this bot`);
        db.close();
        return null;
    }
    const clientId = Number(account.id);
    let warned = false;
    const authDir = opts.authDir || path.join('/home/ubuntu/CLIENTS-BOTS/clients', String(name));

    function guard(fn) {
        return function () {
            try { return fn.apply(null, arguments); }
            catch (e) {
                if (!warned) {
                    console.error(`[${name}] mobile capture failed: ${e && e.message ? e.message : e}`);
                    warned = true;
                }
                return false;
            }
        };
    }

    function readMappingValue(file) {
        try {
            const raw = fs.readFileSync(file, 'utf8').trim();
            let value = raw;
            try { value = JSON.parse(raw); } catch (e) { }
            return String(value).replace(/^["']|["']$/g, '').trim();
        } catch (e) {
            return '';
        }
    }

    /** Baileys stores PN -> LID as <pn>.json and LID -> PN as <lid>_reverse.json. */
    function syncMappingsFromAuthDir() {
        let count = 0;
        let entries = [];
        try { entries = fs.readdirSync(authDir); } catch (e) { return 0; }

        for (const file of entries) {
            let lid = null;
            let phone = null;

            const reverse = file.match(/^lid-mapping-(\d{5,16})_reverse\.json$/);
            if (reverse) {
                lid = reverse[1];
                const raw = readMappingValue(path.join(authDir, file));
                if (/^\d{7,15}$/.test(raw)) phone = raw;
            } else {
                const forward = file.match(/^lid-mapping-(\d{7,15})\.json$/);
                if (forward) {
                    phone = forward[1];
                    const raw = readMappingValue(path.join(authDir, file));
                    if (/^\d{5,16}$/.test(raw)) lid = raw;
                }
            }

            if (lid && phone && store.upsertLidMap(db, clientId, lid + '@lid', phone)) count++;
        }

        const moved = store.migrateLids(db, clientId);
        if (count > 0 || moved > 0) {
            console.log(`${name} synced ${count} LID mappings (${moved} stored rows converted)`);
        }
        return count;
    }

    function learnFromAltKeys(key) {
        if (!key) return;
        const pairs = [
            [key.remoteJid, key.remoteJidAlt],
            [key.participant, key.participantAlt]
        ];
        for (const [primary, alt] of pairs) {
            if (!primary || !alt) continue;
            const lid = store.isLidJid(primary) ? primary : (store.isLidJid(alt) ? alt : null);
            const pn = store.isPhoneJid(primary) ? primary : (store.isPhoneJid(alt) ? alt : null);
            if (lid && pn) {
                store.upsertLidMap(db, clientId, lid, store.bareUser(pn));
            }
        }
    }

    // Initialise mappings before any message is captured so existing LID rows
    // are converted and future rows use phone JIDs immediately.
    try { syncMappingsFromAuthDir(); } catch (e) {
        console.error(`[${name}] LID mapping sync failed: ${e && e.message ? e.message : e}`);
    }
    const mappingTimer = setInterval(() => {
        try { syncMappingsFromAuthDir(); } catch (e) { }
    }, 5 * 60 * 1000);
    if (mappingTimer.unref) mappingTimer.unref();

    // WhatsApp media URLs expire, so the bot must download at capture time.
    // Only a small JPEG is kept; the original buffer is discarded immediately.
    const THUMB_SOURCE_MAX = 40 * 1024 * 1024;
    let activeThumbs = 0;
    function rememberName(jid, name) {
        const clean = String(jid || '');
        const label = String(name || '').trim();
        if (!clean || !label || clean === 'status@broadcast' || /@g\.us$/i.test(clean)) return;
        store.upsertContact(db, clientId, {
            jid: clean,
            phone: store.isPhoneJid(clean) ? store.bareUser(clean) : null,
            pushName: label
        });
    }
    function withTimeout(promise, ms) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('media download timed out')), ms);
            Promise.resolve(promise).then(
                (value) => { clearTimeout(timer); resolve(value); },
                (error) => { clearTimeout(timer); reject(error); }
            );
        });
    }
    function queueStatusThumbnail(msg, statusId, type) {
        if (!['image', 'video'].includes(type) || activeThumbs >= 2) return;
        const media = msg.message && (msg.message.imageMessage || msg.message.videoMessage);
        const size = media ? Number(media.fileLength) || 0 : 0;
        if (size > THUMB_SOURCE_MAX) return;
        activeThumbs++;
        Promise.resolve()
            .then(() => withTimeout(
                downloadMediaMessage({ key: msg.key, message: msg.message }, 'buffer', {}),
                45000
            ))
            .then((buffer) => store.saveStatusThumbnail(db, clientId, statusId, buffer))
            .catch((e) => {
                if (!warned) console.warn(`[${name}] status thumbnail skipped: ${e && e.message ? e.message : e}`);
            })
            .finally(() => { activeThumbs--; });
    }

    return {
        clientId,

        captureMessage: guard(function (msg, type) {
            if (!msg || !msg.key) return false;
            const rawJid = String(msg.key.remoteJid || '');
            if (!rawJid || rawJid === 'status@broadcast') return false;
            if (msg.message && (msg.message.protocolMessage || msg.message.reactionMessage)) return false;

            learnFromAltKeys(msg.key);
            const jid = store.canonicalJid(db, clientId, rawJid);
            const ts = messageTime(msg.messageTimestamp);
            const content = contentOf(msg.message);
            rememberName(jid, msg.pushName);
            if (msg.key.participant) rememberName(msg.key.participant, msg.pushName);
            store.insertMessage(db, {
                clientId,
                msgId: String(msg.key.id || `${ts}-${Math.random()}`),
                chatJid: jid,
                senderJid: msg.key.participant
                    ? store.canonicalJid(db, clientId, String(msg.key.participant))
                    : (msg.key.fromMe ? null : jid),
                senderName: msg.pushName || null,
                fromMe: !!msg.key.fromMe,
                msgType: content.type,
                body: content.body,
                caption: content.caption,
                mediaPath: null,
                mediaMime: content.mime,
                mediaSize: content.size,
                ts,
                status: msg.key.fromMe ? 'sent' : 'received'
            });
            void type;
            return true;
        }),

        captureStatus: guard(function (msg) {
            if (!msg || !msg.key || !msg.message) return false;
            if (String(msg.key.remoteJid || '') !== 'status@broadcast') return false;
            if (msg.message.protocolMessage || msg.message.reactionMessage) return false;

            learnFromAltKeys(msg.key);
            const ts = messageTime(msg.messageTimestamp);
            const content = contentOf(msg.message);
            if (content.type === 'reaction' || content.type === 'protocol') return false;
            const rawSender = String(msg.key.participant || msg.key.participantAlt || msg.key.remoteJidAlt || msg.key.remoteJid || '');
            rememberName(rawSender, msg.pushName);
            const statusId = String(msg.key.id || `${ts}-${Math.random()}`);
            store.insertStatus(db, {
                clientId,
                statusId,
                senderJid: rawSender === 'status@broadcast' ? rawSender : store.canonicalJid(db, clientId, rawSender),
                senderName: msg.pushName || null,
                msgType: content.type,
                caption: content.caption || content.body,
                mediaPath: null,
                mediaMime: content.mime,
                mediaSize: content.size,
                ts,
                seenAt: null
            });
            queueStatusThumbnail(msg, statusId, content.type);
            return true;
        }),

        captureContact: guard(function (contact) {
            if (!contact || !contact.id) return false;
            store.upsertContact(db, clientId, {
                jid: String(contact.id),
                lid: contact.lid || null,
                phone: contact.phoneNumber || null,
                phoneNumber: contact.phoneNumber || null,
                pushName: contact.pushName || contact.shortName || null,
                savedName: contact.name || contact.savedName || null
            });
            return true;
        }),

        // Baileys emits { id, presences: { [participant]: PresenceData } }.
        // For a 1:1 chat `id` is the contact; for a group `id` is the group and
        // each participant is a contact. Only the latter case is stored per
        // participant so the app can show a contact's state in any chat.
        capturePresence: guard(function (update) {
            if (!update || typeof update !== 'object') return false;
            const rawId = String(update.id || '');
            if (!rawId) return false;
            const presences = update.presences && typeof update.presences === 'object'
                ? update.presences
                : {};
            const isGroup = /@g\.us$/i.test(rawId);
            let saved = 0;
            for (const [participant, data] of Object.entries(presences)) {
                if (!data || typeof data !== 'object') continue;
                const target = isGroup ? String(participant || '') : rawId;
                if (!target) continue;
                if (store.setPresence(db, clientId, target, {
                    jid: target,
                    presence: data.lastKnownPresence,
                    lastSeen: data.lastSeen
                })) saved++;
            }
            return saved > 0;
        }),

        syncMappings: guard(syncMappingsFromAuthDir),

        // Baileys may address a status sender by an opaque LID (sometimes with
        // a device suffix). Reactions to status@broadcast must list a real
        // user JID in statusJidList, so expose the same canonicalisation the
        // status capture path uses.
        resolveJid: guard(function (jid) {
            if (!jid) return '';
            return store.canonicalJid(db, clientId, String(jid));
        }),


        close: function () {
            try { clearInterval(mappingTimer); } catch (e) { }
            try { db.close(); } catch (e) { }
        }
    };
}

module.exports = { createCapture, enabledFor, configuredClients };