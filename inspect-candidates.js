'use strict';

const fs = require('fs');
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const db = new Database('/home/ubuntu/dashboard/dashboard.db', { readonly: true });

const ids = [2, 4, 5, 8, 9, 10, 11, 16, 17, 19, 20, 21, 22];
const count = (sql, ...params) => {
  try { return db.prepare(sql).get(...params).c; } catch (e) { return 'ERR:' + e.message; }
};
const latest = (sql, ...params) => {
  try { const row = db.prepare(sql).get(...params); return row && row.v; } catch (e) { return 'ERR:' + e.message; }
};

for (const id of ids) {
  const a = db.prepare('SELECT * FROM clients_auth WHERE id = ?').get(id);
  if (!a) continue;
  const n = a.client_name;
  const phoneVariants = [String(a.phone || ''), '254' + String(a.phone || '').replace(/^0/, '')]
    .filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i);
  const phoneSql = phoneVariants.map(() => '?').join(',');
  const aiBase = '/home/ubuntu/CLIENTS-AI-BOTS/data/clients/' + n;
  const botBase = '/home/ubuntu/CLIENTS-BOTS/clients/' + n;
  const out = {
    id: a.id,
    name: n,
    created: a.created_at,
    phone: a.phone,
    email: a.email,
    oauth: a.oauth_provider,
    sessions: count('SELECT COUNT(*) c FROM sessions WHERE client_id = ?', id),
    sessionUpdated: latest('SELECT MAX(updated_at) v FROM sessions WHERE client_id = ?', id),
    tickets: count('SELECT COUNT(*) c FROM native_login_tickets WHERE client_id = ?', id),
    notificationReads: count('SELECT COUNT(*) c FROM notification_reads WHERE client_name = ?', n),
    payments: count('SELECT COUNT(*) c FROM payment_claims WHERE client_name = ?', n),
    portal: count('SELECT COUNT(*) c FROM portal_notifications WHERE account = ?', n),
    audit: count('SELECT COUNT(*) c FROM audit_log WHERE target = ?', n),
    trial: count(`SELECT COUNT(*) c FROM trial_used WHERE phone IN (${phoneSql})`, ...phoneVariants),
    pendingCodes: count(`SELECT COUNT(*) c FROM pending_codes WHERE phone IN (${phoneSql})`, ...phoneVariants),
    mobileChats: count('SELECT COUNT(*) c FROM mobile_chats WHERE client_id = ?', id),
    mobileMessages: count('SELECT COUNT(*) c FROM mobile_messages WHERE client_id = ?', id),
    botFiles: fs.existsSync(botBase) ? fs.readdirSync(botBase).length : 0,
    aiFiles: fs.existsSync(aiBase) ? fs.readdirSync(aiBase).length : 0,
    aiFilesList: fs.existsSync(aiBase) ? fs.readdirSync(aiBase).slice(0, 20) : []
  };
  console.log(JSON.stringify(out));
}

console.log('SMOKE_BUILD5_AUDIT=' + JSON.stringify(db.prepare(
  "SELECT id, actor, action, target, result, created_at FROM audit_log WHERE result LIKE ? ORDER BY id DESC LIMIT 20"
).all('%build-5%')));
console.log('SMOKE_APK_DOWNLOAD_PORTAL=' + JSON.stringify(db.prepare(
  "SELECT id, event, account, method, created_at FROM portal_notifications WHERE event = ? ORDER BY id DESC LIMIT 20"
).all('download')));
