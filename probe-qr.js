const { default: makeWASocket, useMultiFileAuthState, Browsers } = require('/home/ubuntu/node_modules/@whiskeysockets/baileys');
const P = require('/home/ubuntu/node_modules/pino');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const CASES = [
  { label: 'tbl-ceskode', browser: ['CESKODE', 'Android', '14.0.0'] },
  { label: 'tbl-android', browser: ['Android', 'Android', '14.0.0'] },
  { label: 'web-control', browser: ['Ubuntu', 'Chrome', '22.04.4'] }
];

async function probe(c) {
  const dir = path.join(ROOT, '.probe-' + c.label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { state } = await useMultiFileAuthState(dir);
  const logFile = '/tmp/probe-' + c.label + '.log';
  const logger = P({ level: 'debug' }, fs.createWriteStream(logFile));
  const sock = makeWASocket({ auth: state, browser: c.browser, syncFullHistory: false, printQRInTerminal: false, logger });
  const out = { label: c.label, browser: JSON.stringify(c.browser), qr: false, err: null, codes: {} };
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { sock.end(undefined); } catch {} setTimeout(resolve, 400); };
    const timer = setTimeout(finish, 12000);
    sock.ev.on('connection.update', (u) => {
      if (u.qr) { out.qr = true; clearTimeout(timer); finish(); }
      if (u.connection === 'close') { out.conn = 'close'; clearTimeout(timer); finish(); }
    });
  });
  await new Promise(r => setTimeout(r, 300));
  const txt = fs.readFileSync(logFile, 'utf8');
  for (const code of ['bad-request', 'rate-overlimit', 'forbidden', 'not-authorized']) {
    if (txt.includes(code)) out.codes[code] = true;
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return out;
}

(async () => {
  for (const c of CASES) {
    try { console.log('RESULT ' + JSON.stringify(await probe(c))); }
    catch (e) { console.log('RESULT ' + JSON.stringify({ label: c.label, outer: e.message })); }
  }
  process.exit(0);
})();
