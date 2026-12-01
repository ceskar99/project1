'use strict';
const fs = require('fs');
const file = '/home/ubuntu/CLIENTS-AI-BOTS/data/ai-device.json';
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
data.phone = null;
data.pairingPhoneClearedAt = new Date().toISOString();
fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
console.log('cleared stale AI device phone');
