'use strict';

const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const db = new Database('/home/ubuntu/dashboard/dashboard.db', { readonly: true });
const names = ['simon1', 'alex', 'simon8', 'Erick', 'Shii', 'Bjjje', 'Joshh'];
for (const name of names) {
  const sub = db.prepare('SELECT plan, expiry, updated_at FROM client_subscriptions WHERE client_name = ?').get(name);
  const payments = db.prepare(
    'SELECT id, plan, amount, status, created_at, activated_at FROM payment_claims WHERE client_name = ? ORDER BY id'
  ).all(name);
  console.log(JSON.stringify({ name, sub, payments }));
}
