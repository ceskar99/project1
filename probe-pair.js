const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/ubuntu/CLIENTS-BOTS/clients';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = path.join(ROOT, '.staging-Admin-probe-' + stamp);
const log = '/tmp/pair-probe-' + stamp + '.log';
fs.mkdirSync(dir, { recursive: true });

const phone = process.argv[2] || '254111742447';
const child = cp.spawn('node', ['login.js', 'Admin', 'code', phone], {
  cwd: '/home/ubuntu/CLIENTS-BOTS',
  env: { ...process.env, CESKODE_AUTH_DIR: dir, CESKODE_PAIR_LOG: log },
  stdio: ['ignore', 'pipe', 'pipe']
});

let out = '';
child.stdout.on('data', d => { out += d.toString(); process.stdout.write(d); });
child.stderr.on('data', d => { out += d.toString(); process.stderr.write(d); });

setTimeout(() => {
  try { child.kill('SIGTERM'); } catch {}
}, 45000);

child.on('exit', () => {
  const txt = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  const verdict = txt.includes('bad-request') ? 'bad-request'
    : txt.includes('rate-overlimit') ? 'rate-overlimit'
    : txt.includes('"type":"error"') ? 'other-error' : 'accepted';
  console.log('VERDICT=' + verdict);
  console.log('STAGING=' + dir);
  console.log('LOG=' + log);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  process.exit(0);
});
