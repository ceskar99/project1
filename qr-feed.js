// QR re-link helper for CESKODE.
// Runs login.js in QR mode, publishes a fresh QR PNG, and on success swaps the
// new session into clients/<NAME> and restarts the bot.
const fs = require('fs');
const cp = require('child_process');
const QR = require('qrcode');

const NAME = process.argv[2];
const STAGING = process.argv[3];
if (!NAME || !STAGING) {
  console.log('usage: node qr-feed.js <name> <staging-dir>');
  process.exit(1);
}

const SERVER = '/home/ubuntu/CLIENTS-BOTS';
const TARGET = SERVER + '/clients/' + NAME;
const PNG = '/tmp/' + NAME + '-qr.png';
const META = '/tmp/' + NAME + '-qr.json';
const LOG = '/tmp/qr-feed.log';

function log(m) {
  fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n');
}
function sh(cmd) {
  try { return cp.execSync(cmd, { encoding: 'utf8', maxBuffer: 8e6, shell: '/bin/bash' }); }
  catch (e) { return (e.stdout || '') + (e.stderr || '') + ' (exit ' + e.status + ')'; }
}

log('start ' + NAME + ' ' + STAGING);

const child = cp.spawn('node', ['login.js', NAME, 'qr'], {
  cwd: SERVER,
  env: { ...process.env, CESKODE_AUTH_DIR: STAGING, CESKODE_PAIR_TIMEOUT_MS: String(15 * 60 * 1000), CESKODE_PAIR_LOG: '/tmp/qr-pair-' + NAME + '.log' },
  stdio: ['ignore', 'pipe', 'pipe']
});

let buffer = '';
let lastRef = '';
let swapped = false;

child.stdout.on('data', async (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    const m = line.match(/^PAIRING_QR:(.+)$/);
    if (m) {
      const ref = m[1].trim();
      if (ref === lastRef) continue;
      lastRef = ref;
      try {
        const tmp = PNG + '.tmp';
        await QR.toFile(tmp, ref, { width: 640, margin: 2, errorCorrectionLevel: 'M' });
        fs.renameSync(tmp, PNG);
        fs.writeFileSync(META, JSON.stringify({ ref, at: Date.now(), iso: new Date().toISOString() }) + '\n');
        log('qr published ' + ref.slice(0, 40));
      } catch (e) { log('qr render failed: ' + e.message); }
    }
    if (line.includes('PAIRING_CONNECTED')) {
      log('connected, swapping in 4s');
      setTimeout(finish, 4000);
    }
    if (line.includes('PAIRING_ERROR') || line.includes('Timed out')) {
      log('pair error: ' + line.slice(0, 300));
    }
  }
});
child.stderr.on('data', (d) => log('stderr: ' + d.toString().slice(0, 400)));

function finish() {
  if (swapped) return;
  swapped = true;
  try {
    const creds = JSON.parse(fs.readFileSync(STAGING + '/creds.json', 'utf8'));
    if (!creds.registered || !creds.me || !creds.me.id) {
      log('abort: staging creds not registered');
      return;
    }
    log('linked as ' + creds.me.id + ' platform=' + creds.platform);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    log(sh('pm2 stop bot-' + NAME));
    if (fs.existsSync(TARGET)) {
      fs.renameSync(TARGET, TARGET + '.pre-relink-' + stamp);
      log('old session backed up');
    }
    fs.renameSync(STAGING, TARGET);
    fs.writeFileSync(TARGET + '/android-class', 'android\n');
    log(sh('pm2 start bot-' + NAME));
    log('swap complete');

    try {
      fs.mkdirSync(SERVER + '/data/' + NAME, { recursive: true });
      const note = [
        'Bot is linked again and back online.',
        '',
        'One last step: open WhatsApp > Settings > Linked devices.',
        'You may still see the old entry for this bot. Tap the OLD entry and choose Log out.',
        'Do not remove the newest one - that is the active connection.'
      ].join('\n');
      fs.appendFileSync(SERVER + '/data/' + NAME + '/msg.txt', note + '\n');
      log('unlink note queued');
    } catch (e) { log('note failed: ' + e.message); }
  } catch (e) { log('finish error: ' + (e && e.message)); }
}

child.on('exit', (code) => {
  log('login exited ' + code);
  setTimeout(() => { if (!swapped) { try { fs.unlinkSync(META); } catch {} } }, 1500);
});
