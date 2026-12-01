'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');

const DB_PATH = '/home/ubuntu/dashboard/dashboard.db';
const BACKUP_PATH = '/home/ubuntu/dashboard/dashboard.db.bak-20261125-precleanup';

const SMOKE = [
  'smokemwvo7nqd6fad',
  'smokemwvo8w0nca61',
  'smokemww3g84a0a86',
  'smokemww3nln03b5b',
  'smokemww4249w774b',
  'smokemwwjp41s1bd3'
];

// No approved payment, no live session, no bot/AI session, no portal/audit trail.
const UNPROVISIONED = ['simon1', 'alex', 'simon8', 'Erick', 'Shii', 'Bjjje', 'Joshh'];

const NAMES = [...SMOKE, ...UNPROVISIONED];
const nameSql = NAMES.map(() => '?').join(',');

function phoneVariants(phone) {
  const p = String(phone || '');
  if (!p) return [];
  const vals = [p];
  if (/^0/.test(p)) vals.push('254' + p.slice(1));
  if (!/^254|^0/.test(p)) vals.push('254' + p);
  return vals.filter((v, i, a) => a.indexOf(v) === i);
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params).c;
}

function removeTree(target) {
  try {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    }
  } catch (e) {
    console.error('WARN could not remove ' + target + ': ' + e.message);
  }
  return false;
}

async function main() {
  const db = new Database(DB_PATH);
  db.pragma('busy_timeout = 10000');

  try { fs.unlinkSync(BACKUP_PATH); } catch (e) { }
  await db.backup(BACKUP_PATH);
  const check = new Database(BACKUP_PATH, { readonly: true });
  const integrity = check.pragma('integrity_check', { simple: true });
  check.close();
  if (integrity !== 'ok') throw new Error('Backup integrity check failed: ' + integrity);
  console.log('BACKUP ok=' + integrity + ' size=' + fs.statSync(BACKUP_PATH).size);

  const accounts = db.prepare(
    `SELECT * FROM clients_auth WHERE client_name IN (${nameSql}) ORDER BY id`
  ).all(...NAMES);
  if (accounts.length !== NAMES.length) {
    const found = accounts.map(a => a.client_name);
    const missing = NAMES.filter(n => !found.includes(n));
    throw new Error('Expected all target accounts to exist; missing: ' + missing.join(', '));
  }

  const ids = accounts.map(a => a.id);
  const idSql = ids.map(() => '?').join(',');
  const phones = [];
  for (const a of accounts) for (const p of phoneVariants(a.phone)) phones.push(p);
  const phoneSql = phones.map(() => '?').join(',');

  // Extra safety for the non-smoke cleanup set: never remove an account that
  // has been paid, provisioned, or actively used.
  for (const a of accounts) {
    if (!UNPROVISIONED.includes(a.client_name)) continue;
    const approved = count(db,
      "SELECT COUNT(*) c FROM payment_claims WHERE client_name = ? AND lower(status) = 'approved'", a.client_name);
    const sessions = count(db, 'SELECT COUNT(*) c FROM sessions WHERE client_id = ?', a.id);
    const portal = count(db, 'SELECT COUNT(*) c FROM portal_notifications WHERE account = ?', a.client_name);
    const audit = count(db, 'SELECT COUNT(*) c FROM audit_log WHERE target = ? OR actor = ?', a.client_name, a.client_name);
    const variants = phoneVariants(a.phone);
    const trialSql = variants.map(() => '?').join(',');
    const trial = variants.length
      ? count(db, `SELECT COUNT(*) c FROM trial_used WHERE phone IN (${trialSql})`, ...variants)
      : 0;
    const botDir = '/home/ubuntu/CLIENTS-BOTS/clients/' + a.client_name;
    const aiDir = '/home/ubuntu/CLIENTS-AI-BOTS/data/clients/' + a.client_name;
    const botFiles = fs.existsSync(botDir) ? fs.readdirSync(botDir).length : 0;
    const aiFiles = fs.existsSync(aiDir) ? fs.readdirSync(aiDir).length : 0;
    if (approved || sessions || portal || audit || trial || botFiles || aiFiles) {
      throw new Error(
        'Refusing to delete ' + a.client_name + ': approved=' + approved + ' sessions=' + sessions +
        ' portal=' + portal + ' audit=' + audit + ' trial=' + trial +
        ' botFiles=' + botFiles + ' aiFiles=' + aiFiles
      );
    }
  }

  const avatars = db.prepare(
    `SELECT client_name, avatar_path FROM clients_auth WHERE id IN (${idSql})`
  ).all(...ids);
  const uploadRoots = [
    path.resolve('/home/ubuntu/dashboard/public/uploads'),
    path.resolve('/home/ubuntu/dashboard/uploads'),
    path.resolve('/home/ubuntu/dashboard/public/avatars')
  ].map(p => p + path.sep);

  const statements = [
    ['sessions', `DELETE FROM sessions WHERE client_id IN (${idSql})`, ids],
    ['native_login_tickets', `DELETE FROM native_login_tickets WHERE client_id IN (${idSql})`, ids],
    ['mobile_tokens', `DELETE FROM mobile_tokens WHERE client_id IN (${idSql})`, ids],
    ['mobile_chats', `DELETE FROM mobile_chats WHERE client_id IN (${idSql})`, ids],
    ['mobile_contacts', `DELETE FROM mobile_contacts WHERE client_id IN (${idSql})`, ids],
    ['mobile_lid_map', `DELETE FROM mobile_lid_map WHERE client_id IN (${idSql})`, ids],
    ['mobile_messages', `DELETE FROM mobile_messages WHERE client_id IN (${idSql})`, ids],
    ['mobile_presence', `DELETE FROM mobile_presence WHERE client_id IN (${idSql})`, ids],
    ['mobile_statuses', `DELETE FROM mobile_statuses WHERE client_id IN (${idSql})`, ids],
    ['mobile_sync', `DELETE FROM mobile_sync WHERE client_id IN (${idSql})`, ids],
    ['notification_reads', `DELETE FROM notification_reads WHERE client_name IN (${nameSql})`, NAMES],
    ['client_subscriptions', `DELETE FROM client_subscriptions WHERE client_name IN (${nameSql})`, NAMES],
    ['payment_claims', `DELETE FROM payment_claims WHERE client_name IN (${nameSql})`, NAMES],
    ['portal_notifications', `DELETE FROM portal_notifications WHERE account IN (${nameSql})`, NAMES],
    ['audit_log', `DELETE FROM audit_log WHERE target IN (${nameSql}) OR actor IN (${nameSql})`, [...NAMES, ...NAMES]]
  ];
  if (phoneSql) {
    statements.push(
      ['auth_tokens', `DELETE FROM auth_tokens WHERE phone IN (${phoneSql})`, phones],
      ['pending_codes', `DELETE FROM pending_codes WHERE phone IN (${phoneSql})`, phones],
      ['code_resend_cooldowns', `DELETE FROM code_resend_cooldowns WHERE phone IN (${phoneSql})`, phones],
      ['trial_used', `DELETE FROM trial_used WHERE phone IN (${phoneSql})`, phones]
    );
  }

  const totals = {};
  db.transaction(() => {
    for (const [label, sql, params] of statements) {
      totals[label] = db.prepare(sql).run(...params).changes;
    }
    totals.clients_auth = db.prepare(
      `DELETE FROM clients_auth WHERE id IN (${idSql})`
    ).run(...ids).changes;
  })();

  console.log('DB_DELETED ' + JSON.stringify(totals));

  let removedDirs = 0;
  for (const name of NAMES) {
    removedDirs += removeTree('/home/ubuntu/CLIENTS-AI-BOTS/data/clients/' + name) ? 1 : 0;
    removedDirs += removeTree('/home/ubuntu/CLIENTS-BOTS/clients/' + name) ? 1 : 0;
    const aiRoot = '/home/ubuntu/CLIENTS-AI-BOTS/data/clients';
    const botRoot = '/home/ubuntu/CLIENTS-BOTS/clients';
    for (const [root, prefix] of [[aiRoot, '.staging-' + name + '-'], [aiRoot, '.retired-' + name + '-'],
      [botRoot, '.staging-' + name + '-'], [botRoot, '.retired-' + name + '-']]) {
      try {
        for (const entry of fs.readdirSync(root)) {
          if (entry.startsWith(prefix)) {
            removedDirs += removeTree(path.join(root, entry)) ? 1 : 0;
          }
        }
      } catch (e) { }
    }
  }
  for (const row of avatars) {
    if (!row.avatar_path) continue;
    const candidate = path.isAbsolute(row.avatar_path)
      ? row.avatar_path
      : path.join('/home/ubuntu/dashboard', row.avatar_path);
    const resolved = path.resolve(candidate);
    if (uploadRoots.some(root => resolved.startsWith(root))) {
      try { fs.unlinkSync(resolved); } catch (e) { }
    }
  }
  console.log('DIRS_REMOVED ' + removedDirs);
  console.log('REMAINING ' + JSON.stringify(
    db.prepare('SELECT id, client_name FROM clients_auth ORDER BY id').all()
  ));

  const verify = {};
  for (const [label, sql, params] of statements) {
    verify[label] = count(db, sql.replace(/^DELETE FROM (\w+)/, 'SELECT COUNT(*) c FROM $1'), ...params);
  }
  console.log('POST_DELETE_REFERENCES ' + JSON.stringify(verify));
  db.close();
}

main().catch(e => {
  console.error('CLEANUP_FAILED ' + e.message);
  process.exit(1);
});
