'use strict';
const D = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const db = new D('/home/ubuntu/dashboard/dashboard.db', { readonly: true });
const account = process.argv[2] || 'smokemww3g84a0a86';
const rows = db.prepare('select id, action, result, meta, created_at from audit_log where target = ? order by id desc limit 20').all(account);
console.log(JSON.stringify(rows, null, 2));
