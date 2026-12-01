// Watches a staging re-link and, on success, swaps it into clients/<NAME>.
const fs = require('fs');
const cp = require('child_process');

const NAME = process.argv[2];
const STAGING = process.argv[3];
const OUT = process.argv[4];
const PAIR_PID = process.argv[5] || '0';
const LOG = '/tmp/relink-watch.log';

function log(m) {
  fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n');
}
function sh(cmd) {
  try { return cp.execSync(cmd, { encoding: 'utf8', maxBuffer: 8e6, shell: '/bin/bash' }); }
  catch (e) { return (e.stdout || '') + (e.stderr || '') + ' (exit ' + e.status + ')'; }
}

const server = '/home/ubuntu/CLIENTS-BOTS';
const target = server + '/clients/' + NAME;
const deadline = Date.now() + 210000;

log('watching ' + STAGING + ' for ' + NAME + ' pid=' + PAIR_PID);

const timer = setInterval(() => {
  let out = '';
  try { out = fs.readFileSync(OUT, 'utf8'); } catch {}

  if (/PAIRING_CONNECTED/.test(out)) {
    clearInterval(timer);
    setTimeout(() => finish(), 4000);
    return;
  }

  const procAlive = PAIR_PID !== '0' && fs.existsSync('/proc/' + PAIR_PID);
  if (Date.now() > deadline || (!procAlive && /PAIRING_ERROR|Timed out|Could not get/.test(out))) {
    clearInterval(timer);
    log('gave up: ' + out.split('\n').filter(Boolean).slice(-3).join(' | '));
  }
}, 2000);

function finish() {
  try {
    const creds = JSON.parse(fs.readFileSync(STAGING + '/creds.json', 'utf8'));
    if (!creds.registered || !creds.me || !creds.me.id) {
      log('abort: staging creds not registered');
      return;
    }
    log('linked as ' + creds.me.id + ' platform=' + creds.platform);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = target + '.pre-relink-' + stamp;

    log(sh('pm2 stop bot-' + NAME));
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      log('old session backed up to ' + backup);
    }
    fs.renameSync(STAGING, target);
    fs.writeFileSync(target + '/android-class', 'android\n');

    log(sh('pm2 start bot-' + NAME));
    log('swap complete');

    try {
      fs.mkdirSync(server + '/data/' + NAME, { recursive: true });
      const note = [
        'Bot is linked again and back online.',
        '',
        'One last step: open WhatsApp > Settings > Linked devices. You may still see the old entry for this bot.',
        'Tap that old entry and choose Log out. Do not remove the newest one.',
        'This keeps the new connection valid and avoids duplicate sessions.'
      ].join('\n');
      fs.appendFileSync(server + '/data/' + NAME + '/msg.txt', note + '\n');
      log('unlink note queued');
    } catch (e) { log('note failed: ' + e.message); }
  } catch (e) {
    log('finish error: ' + (e && e.message));
  }
}

setTimeout(() => process.exit(0), 230000);
