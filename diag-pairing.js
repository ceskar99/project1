const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers
} = require('/home/ubuntu/node_modules/@whiskeysockets/baileys');
const P = require('/home/ubuntu/node_modules/pino');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const PHONE = '254111742447';

const VARIANTS = [
  ['android-empty-version', Browsers.android('CESKODE')],
  ['android-with-version', ['CESKODE', 'Android', '14.0.0']],
  ['ubuntu-chrome', ['Ubuntu', 'Chrome', '20.0.04']]
];

async function testOne(label, browser) {
  const dir = path.join(ROOT, '.diag-pair-' + label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { state } = await useMultiFileAuthState(dir);

  const sock = makeWASocket({
    auth: state,
    browser,
    syncFullHistory: false,
    printQRInTerminal: false,
    logger: P({ level: 'silent' })
  });

  const result = { label, browser: JSON.stringify(browser), error: null, code: null, status: null };
  let done = false;

  // capture raw frames to see server-side rejection
  try {
    const ws = sock.ws;
    ws.on('message', (data) => {
      const text = data.toString();
      if (text.includes('type="error"') || text.includes('bad-request')) {
        const m = text.match(/<iq[^>]*type="error"[^>]*>/g) || text.match(/bad-request/g);
        if (m) result.error = m.join(' ');
      }
    });
  } catch (e) {
    result.error = 'ws unavailable: ' + e.message;
  }

  await new Promise((resolve) => {
    const timer = setTimeout(() => finish('timeout'), 20000);
    function finish(status) {
      if (done) return;
      done = true;
      result.status = status;
      clearTimeout(timer);
      try { sock.end(undefined); } catch {}
      setTimeout(resolve, 400);
    }
    sock.ev.on('connection.update', async (u) => {
      if (u.qr && !result.code) {
        try {
          result.code = await sock.requestPairingCode(PHONE);
          // give the server time to answer with an error stanza
          setTimeout(() => finish('requested'), 6000);
        } catch (e) {
          result.error = 'throw: ' + (e?.message || e);
          finish('threw');
        }
      }
      if (u.connection === 'open') finish('open');
      if (u.connection === 'close') {
        const sc = u.lastDisconnect?.error?.output?.statusCode;
        if (!done) { result.error = (result.error || '') + ' close:' + sc + ' ' + (u.lastDisconnect?.error?.message || ''); finish('closed'); }
      }
    });
  });

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return result;
}

(async () => {
  for (const [label, browser] of VARIANTS) {
    try {
      const r = await testOne(label, browser);
      console.log('RESULT ' + JSON.stringify(r));
    } catch (e) {
      console.log('RESULT ' + JSON.stringify({ label, error: 'outer: ' + e.message }));
    }
  }
  process.exit(0);
})();
