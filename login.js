const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers
} = require('@whiskeysockets/baileys');
const P = require('pino');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode-terminal');

const [, , name, mode, phoneRaw] = process.argv;

if (!name || !/^[A-Za-z0-9_-]+$/.test(name) || !['qr', 'code'].includes(mode)) {
    console.log('Usage: node login.js <name> qr OR node login.js <name> code <phone>');
    process.exit(1);
}

const phone = (phoneRaw || '').replace(/\D/g, '');
if (mode === 'code' && phone.length < 8) {
    console.log('For code mode, use the country code and digits only.');
    process.exit(1);
}

const CLIENTS_DIR = path.resolve(__dirname, 'clients');
const requestedAuthDir = process.env.CESKODE_AUTH_DIR;
let AUTH_DIR = path.join(CLIENTS_DIR, name);

if (requestedAuthDir) {
    const candidate = path.resolve(requestedAuthDir);
    const expectedPrefix = `.staging-${name}-`;

    if (
        path.dirname(candidate) !== CLIENTS_DIR ||
        !path.basename(candidate).startsWith(expectedPrefix)
    ) {
        console.error('PAIRING_ERROR:Invalid staging directory.');
        process.exit(1);
    }

    AUTH_DIR = candidate;
}
// Android tablet-class companion identity. A phone cannot be linked as a
// companion, so we register as an Android tablet, which still receives the
// phone-only view-once fanout.
const ANDROID_BROWSER = ['CESKODE', 'Android', '14.0.0'];
// Android-class pairing is opt-in only: WhatsApp currently refuses it for
// normal links, so client onboarding must stay web-class.
const USE_ANDROID = process.env.CESKODE_PAIR_ANDROID === '1';
const PAIR_BROWSER = USE_ANDROID ? ANDROID_BROWSER : Browsers.windows('Brave');
const PAIR_DEBUG_LOG = process.env.CESKODE_PAIR_LOG || '';

function makeLogger() {
    if (!PAIR_DEBUG_LOG) return P({ level: 'silent' });
    const level = process.env.CESKODE_PAIR_TRACE === '1' ? 'trace' : 'debug';
    try { return P({ level }, fs.createWriteStream(PAIR_DEBUG_LOG, { flags: 'a' })); }
    catch { return P({ level: 'silent' }); }
}

function reportServerVerdict() {
    if (!PAIR_DEBUG_LOG) return;
    setTimeout(() => {
        try {
            const txt = fs.readFileSync(PAIR_DEBUG_LOG, 'utf8');
            if (txt.includes('rate-overlimit')) console.log('PAIRING_SERVER:rate-overlimit');
            else if (txt.includes('bad-request')) console.log('PAIRING_SERVER:bad-request');
            else if (txt.includes('type\":\"error\"')) console.log('PAIRING_SERVER:other-error');
            else console.log('PAIRING_SERVER:accepted');
        } catch {}
    }, 4000);
}

const TIMEOUT_MS = Number(process.env.CESKODE_PAIR_TIMEOUT_MS) || 3 * 60 * 1000;

let attempts = 0;
let codeShown = false;
let qrShown = false;
let finished = false;
let activeSock = null;
// Set before the auth folder is renamed so an in-flight creds write is not
// sent to a folder that no longer exists.
let sessionArchived = false;
let saveCredsSafe = async () => {};
// Credential writes are serialized so the close handler can await them before
// reconnecting. WhatsApp emits creds.update and 515 back-to-back; reconnecting
// from disk too early loads stale, unpaired credentials.
let credsSave = Promise.resolve();

// A session counts as linked only once WhatsApp has confirmed registration.
// Baileys writes `me` during the handshake, so me.id alone proves nothing.
function isLinkedCreds(c) {
    return Boolean(c && c.registered === true && c.me && c.me.id);
}

// Archive a half-finished pairing instead of deleting it.
// A real linked session is never touched, because we check for creds.me.id first.
function archiveIncompleteSession() {
    sessionArchived = true;   // stop new writes before the folder is renamed
    try {
        if (!fs.existsSync(AUTH_DIR)) return;
        let linked = false;
        try {
            const creds = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, 'creds.json'), 'utf8'));
            linked = isLinkedCreds(creds);
        } catch {}
        if (linked) {
            console.log('PAIRING_NOTE: existing linked session kept untouched');
            sessionArchived = false;   // nothing was archived
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.renameSync(AUTH_DIR, AUTH_DIR + '.incomplete-' + stamp);
        console.log('PAIRING_NOTE: incomplete session archived');
    } catch (e) {
        console.error('PAIRING_NOTE: could not archive session folder: ' + (e && e.message));
    }
}

function fail(msg) {
    if (finished) return;
    console.error('PAIRING_ERROR:' + msg);
    try {
        if (!finished) archiveIncompleteSession();
    } catch {}
    process.exit(1);
}

process.on('SIGTERM', () => {
    if (!finished) {
        try { activeSock?.end(undefined); } catch {}
        try { archiveIncompleteSession(); } catch {}
    }
    process.exit(143);
});

process.on('SIGINT', () => {
    if (!finished) {
        try { activeSock?.end(undefined); } catch {}
        try { archiveIncompleteSession(); } catch {}
    }
    process.exit(130);
});

setTimeout(() => {
    if (!finished) fail('Timed out after 3 minutes. Please try again.');
}, TIMEOUT_MS);

async function connect() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    // Clear stale pairing state left by previous failed attempts, but only
    // while the session is NOT registered. After a pairing code is accepted,
    // WhatsApp sends stream:error 515 ("restart required") together with fresh
    // me/platform credentials. Deleting those here makes the mandatory restart
    // begin unauthenticated again, so the customer's code never completes.
    if (state.creds && state.creds.registered !== true) {
        for (const key of ['pairingCode', 'me', 'platform']) {
            if (state.creds[key] !== undefined) delete state.creds[key];
        }
        try { await saveCreds(); } catch (_) {}
    }

    // If a failure/timeout archives the folder while a write is queued, the
    // write used to crash with ENOENT. Ignore writes after an archive, and
    // recreate the folder for a genuinely unexpected disappearance.
    saveCredsSafe = async () => {
        if (sessionArchived) return;
        try {
            await saveCreds();
        } catch (err) {
            if (sessionArchived) return;   // deliberate archive, nothing to save
            if (err?.code === 'ENOENT') {
                try {
                    fs.mkdirSync(AUTH_DIR, { recursive: true });
                    await saveCreds();
                } catch (e2) {
                    console.error('PAIRING_ERROR:Could not save credentials: ' + (e2?.message || e2));
                }
            } else {
                console.error('PAIRING_ERROR:Could not save credentials: ' + (err?.message || err));
            }
        }
    };
    if (USE_ANDROID) {
        try { fs.writeFileSync(path.join(AUTH_DIR, 'android-class'), 'android\n'); } catch {}
    }

    if (attempts === 0 && isLinkedCreds(state.creds)) {
        console.log('PAIRING_ERROR:This account is already linked.');
        finished = true;
        process.exit(1);
    }

    const sock = makeWASocket({
        auth: state,
        browser: PAIR_BROWSER,
        syncFullHistory: false,
        printQRInTerminal: false,
        logger: makeLogger()
    });

    activeSock = sock;
    sock.ev.on('creds.update', () => {
        credsSave = credsSave.then(() => saveCredsSafe()).catch(() => {});
    });

    let codeRequested = false;

    async function requestCodeNow() {
        if (mode !== 'code' || codeRequested || finished) return;
        if (state.creds.registered) return;
        codeRequested = true;
        // One code per pairing session: once requested, never request again
        // even if the socket reconnects. A new code would invalidate the one
        // already shown to the customer.
        try {
            const raw = await sock.requestPairingCode(phone);
            codeShown = true;
            const pretty = raw.match(/.{1,4}/g).join('-');
            reportServerVerdict();
            console.log('PAIRING_CODE:' + pretty);
            console.log('\n==============================');
            console.log('  PAIRING CODE: ' + pretty);
            console.log('==============================');
            console.log('WhatsApp > Linked devices > Link a device >');
            console.log('"Link with phone number instead", then enter the code.\n');
        } catch (err) {
            fail('Could not get a pairing code: ' + (err?.message || 'unknown error'));
        }
    }

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && mode === 'qr' && !qrShown) {
            qrShown = true;
            console.log('PAIRING_QR:' + qr);
            console.log('\nScan using WhatsApp > Linked devices > Link a device:\n');
            qrcode.generate(qr, { small: true });
        }

        // The first QR event means the socket handshake is done. Asking for a
        // pairing code before this is what makes WhatsApp return 401.
        if (qr && mode === 'code' && !codeRequested) {
            await requestCodeNow();
        }

        if (connection === 'open') {
            finished = true;
            console.log('PAIRING_CONNECTED');
            setTimeout(() => {
                try { sock.end(undefined); } catch {}
                process.exit(0);
            }, 1500);
        }

        if (connection === 'close' && !finished) {
            const disconnectError = lastDisconnect?.error;
            const status = disconnectError?.output?.statusCode;
            console.error('PAIRING_DISCONNECT:', JSON.stringify({
                status,
                name: disconnectError?.name,
                message: disconnectError?.message
            }));

            // Never reconnect before the pair-success credentials are on disk.
            await credsSave;

            // WhatsApp explicitly logged us out: nothing more to do.
            if (status === DisconnectReason.loggedOut) {
                return fail(`WhatsApp closed the pairing connection (status ${status}).`);
            }

            // 515 is the expected "restart required" signal sent immediately
            // after a pairing code is accepted. Reconnect right away with the
            // freshly saved credentials. requestCodeNow() still refuses a
            // second code, so the code already shown stays valid.
            if (status === DisconnectReason.restartRequired) {
                console.log('PAIRING_RESTART: reconnecting with paired credentials');
                return connect().catch(e => fail(e?.message || 'Connection error'));
            }

            // If a pairing code has already been shown, the customer is entering
            // it on their phone. Don't reconnect for other transient closes:
            // each reconnect risks a new code that invalidates the one shown.
            if (codeShown && !finished) {
                return;
            }

            attempts++;
            if (attempts > 8) return fail('Too many connection attempts.');

            setTimeout(() => connect().catch(e => fail(e?.message || 'Connection error')), 1500);
        }
    });

    // Fallback in case no handshake event arrives: try once after 8 seconds.
    if (mode === 'code') {
        setTimeout(() => { requestCodeNow(); }, 8000);
    }
}

connect().catch(e => fail(e?.message || 'Connection error'));
