'use strict';
const fs = require('fs');
const http = require('http');
const env = fs.readFileSync('/home/ubuntu/CLIENTS-AI-BOTS/.env', 'utf8');
const match = env.match(/^DASHBOARD_TOKEN=(.*)$/m);
const token = match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
const payload = Buffer.from('{}');
const req = http.request({
    host: '127.0.0.1',
    port: 3101,
    path: '/api/assistant/report/send',
    method: 'POST',
    headers: {
        'x-admin-token': token,
        'Content-Type': 'application/json',
        'Content-Length': payload.length
    }
}, (res) => {
    let data = '';
    res.on('data', (c) => { data += c; });
    res.on('end', () => {
        console.log('HTTP ' + res.statusCode);
        console.log(data);
    });
});
req.on('error', (e) => { console.error('ERROR ' + e.message); process.exitCode = 1; });
req.write(payload);
req.end();
