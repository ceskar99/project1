const { default: makeWASocket, useMultiFileAuthState } = require('/home/ubuntu/node_modules/@whiskeysockets/baileys');
const P = require('/home/ubuntu/node_modules/pino');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const PHONE = '254111742447';

const CASES = [
  { label: 'tbl-ua-android', pt: 'ANDROID_TABLET', ua: 'ANDROID', web: '1', browser: ['CESKODE', 'Android', '14.0.0'] },
  { label: 'tbl-ua-android-noweb', pt: 'ANDROID_TABLET', ua: 'ANDROID', web: '0', browser: ['CESKODE', 'Android', '14.0.0'] },
  { label: 'phone-ua-android', pt: 'ANDROID_PHONE', ua: 'ANDROID', web: '1', browser: ['CESKODE', 'Android', '14.0.0'] },
  { label: 'tbl-android-chrome', pt: 'ANDROID_TABLET', ua: 'ANDROID', web: '0', browser: ['Android', 'Chrome', '14.0.0'] },
  { label: 'ipad-ua-ios-noweb', pt: 'IPAD', ua: 'IOS', web: '0', browser: ['iPad', 'Safari', '17.0'] }
];

async function run(c) {
  process.env.WA_PLATFORM_TYPE = c.pt;
  process.env.WA_UA_PLATFORM = c.ua;
  process.env.WA_NO_WEBINFO = c.web === '0' ? '1' : '0';

  const dir = path.join(ROOT, '.diag3-' + c.label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const { state } = await useMultiFileAuthState(dir);
  const logFile = '/tmp/diag3-' + c.label + '.log';
  const logger = P({ level: 'debug' }, fs.createWriteStream(logFile));

  const sock = makeWASocket({ auth: state, browser: c.browser, syncFullHistory: false, printQRInTerminal: false, logger });
  const out = { label: c.label, pt: c.pt, ua: c.ua, noWeb: c.web === '0', code: null };

  await new Promise((resolve) => {
    let done = false;
    const finish = (s) => { if (done) return; done = true; out.state = s; try { sock.end(undefined); } catch {} setTimeout(resolve, 600); };
    const timer = setTimeout(() => finish('timeout'), 22000);
    sock.ev.on('connection.update', async (u) => {
      if (u.qr && !out.code) {
        try { out.code = await sock.requestPairingCode(PHONE); } catch (e) { out.err = e.message; }
        setTimeout(() => { clearTimeout(timer); finish('requested'); }, 6000);
      }
      if (u.connection === 'open') { clearTimeout(timer); finish('open'); }
    });
  });

  await new Promise(r => setTimeout(r, 400));
  const txt = fs.readFileSync(logFile, 'utf8');
  out.badRequest = /bad-request/.test(txt);
  const m = txt.split('\n').map(l => { const i = l.indexOf('communication recv'); return i >= 0 ? l : null; }).filter(Boolean);
  out.serverErrors = m.slice(0, 3).map(l => l.slice(0, 300));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return out;
}

(async () => {
  for (const c of CASES) {
    try { console.log('RESULT ' + JSON.stringify(await run(c))); }
    catch (e) { console.log('RESULT ' + JSON.stringify({ label: c.label, outer: String(e && e.message || e) })); }
  }
  process.exit(0);
})();
