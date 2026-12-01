'use strict';
const fs = require('fs');
const http = require('http');
const env = fs.readFileSync('/home/ubuntu/CLIENTS-AI-BOTS/.env', 'utf8');
const match = env.match(/^DASHBOARD_TOKEN=(.*)$/m);
const token = match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
const taxonomy = require('/home/ubuntu/dashboard/assistant-taxonomy.js');

function call(method, path, body) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: 3101,
            method,
            path,
            headers: Object.assign(
                { 'x-admin-token': token },
                payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
            )
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                let parsed = data;
                try { parsed = JSON.parse(data); } catch (e) { }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

(async () => {
    const type = 'Individual';
    const category = Object.keys(taxonomy[type])[0];
    const subcategory = Object.keys(taxonomy[type][category])[0];
    const useCase = taxonomy[type][category][subcategory][0];
    const checks = [
        ['GET', '/health'],
        ['GET', '/api/assistant/config'],
        ['POST', '/api/assistant/quote', {
            selection: {
                type,
                useCases: [{ category, subcategory, useCase }],
                keyMode: 'ceskode'
            },
            hasStatusBot: true
        }],
        ['GET', '/api/assistant/report'],
        ['GET', '/api/assistant/device/status'],
        ['GET', '/api/assistant/device/qr']
    ];
    for (const [method, path, body] of checks) {
        try {
            const result = await call(method, path, body);
            console.log(method + ' ' + path + ' -> ' + result.status);
            console.log(JSON.stringify(result.body));
        } catch (e) {
            console.log(method + ' ' + path + ' -> ERROR ' + e.message);
        }
    }
})();
