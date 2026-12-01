const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers
} = require('/home/ubuntu/node_modules/@whiskeysockets/baileys');
const P = require('/home/ubuntu/node_modules/pino');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const PHONE = '254111742447';

const VARIANTS = [
  ['android-cur', Browsers.android('CESKODE')],
  ['android-ver', ['CESKODE', 'Android', '14.0.0']],
  ['android-br', Browsers.android('Chrome')],
  ['ubuntu', Browsers.ubuntu('Chrome')]
];

async function testOne(label, browser) {
  const dir = path.join(ROOT, '.diag2-' + label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { state } = await useMultiFileAuthState(dir);
  const logFile = '/tmp/diag2-' + label + '.log';
  const logger = P({ level: 'debug' }, fs.createWriteStream(logFile));

  const sock = makeWASocket({
    auth: state,
    browser,
    syncFullHistory: false,
    printQRInTerminal: false,
    logger
  });

  const out = { label, browser: JSON.stringify(browser), code: null, err: null };
  await new Promise((resolve) => {
    let done = false;
    const finish = (s) => { if (done) return; done = true; out.state = s; try { sock.end(undefined); } catch {} setTimeout(resolve, 500); };
    const timer = setTimeout(() => finish('timeout'), 22000);
    sock.ev.on('connection.update', async (u) => {
      if (u.qr && !out.code) {
        try {
          out.code = await sock.requestPairingCode(PHONE);
        } catch (e) { out.err = 'throw ' + (e?.message || e); }
        setTimeout(() => { clearTimeout(timer); finish('requested'); }, 7000);
      }
      if (u.connection === 'open') { clearTimeout(timer); finish('open'); }
    });
  });

  try { logger.flush && logger.flush(); } catch {}
  await new Promise(r => setTimeout(r, 300));
  const txt = fs.readFileSync(logFile, 'utf8');
  const errLines = txt.split('\n').filter(l => l.includes('type":"error"') || l.includes('bad-request') || l.includes('Communication recv') || l.includes('"err"'));
  out.errSample = errLines.slice(0, 6).map(l => l.slice(0, 400));
  out.badRequest = /bad-request/.test(txt);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return out;
}

(async () => {
  for (const [label, browser] of VARIANTS) {
    try {
      console.log('RESULT ' + JSON.stringify(await testOne(label, browser)));
    } catch (e) {
      console.log('RESULT ' + JSON.stringify({ label, outer: e.message }));
    }
  }
  process.exit(0);
})();
