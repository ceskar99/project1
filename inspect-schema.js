'use strict';

const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const db = new Database('/home/ubuntu/dashboard/dashboard.db', { readonly: true });

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
for (const row of tables) {
  const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(row.name)})`).all()
    .map(c => `${c.name}:${c.type}${c.pk ? '*' : ''}`).join(', ');
  console.log(`${row.name} | ${cols}`);
}
