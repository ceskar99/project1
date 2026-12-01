'use strict';
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');
const db = new Database('/home/ubuntu/dashboard/dashboard.db');
const account = process.argv[2] || 'smokemwvo7nqd6fad';
console.log(JSON.stringify(db.prepare(`SELECT id,event,method,device,ip,user_agent,whatsapp_status,whatsapp_error
  FROM portal_notifications WHERE account = ? ORDER BY id DESC`).all(account), null, 2));
