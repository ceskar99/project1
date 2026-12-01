const { default: makeWASocket, useMultiFileAuthState } = require('/home/ubuntu/node_modules/@whiskeysockets/baileys');
const P = require('/home/ubuntu/node_modules/pino');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const CASES = [
  { label: 'qr-tablet', browser: ['CESKODE', 'Android', '14.0.0'] },
  { label: 'qr-ubuntu', browser: ['Ubuntu', 'Chrome', '22.04.4'] }
];

async function probe(c) {
  const dir = path.join(ROOT, '.probe4-' + c.label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { state } = await useMultiFileAuthState(dir);
  const logFile = '/tmp/probe4-' + c.label + '.log';
  const logger = P({ level: 'debug' }, fs.createWriteStream(logFile));
  const sock = makeWASocket({ auth: state, browser: c.browser, syncFullHistory: false, printQRInTerminal: false, logger });
  const out = { label: c.label, browser: JSON.stringify(c.browser), qrCount: 0 };

  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { sock.end(undefined); } catch {} setTimeout(resolve, 500); };
    const hardStop = setTimeout(finish, 26000);
    sock.ev.on('connection.update', (u) => {
      if (u.qr) {
        out.qrCount++;
        // keep the socket alive long enough for the server to validate the
        // registration payload (device props + user agent)
        setTimeout(() => { clearTimeout(hardStop); finish(); }, 12000);
      }
      if (u.connection === 'open') { out.conn = 'open'; clearTimeout(hardStop); finish(); }
    });
  });

  await new Promise(r => setTimeout(r, 400));
  const txt = fs.readFileSync(logFile, 'utf8');
  out.badRequest = /bad-request/.test(txt);
  out.rateOverlimit = /rate-overlimit/.test(txt);
  out.errors = txt.split('\n').filter(l => l.includes('type":"error"')).slice(0, 3).map(l => l.slice(0, 260));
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
