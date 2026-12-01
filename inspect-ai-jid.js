'use strict';
const fs = require('fs');
const file = '/home/ubuntu/CLIENTS-AI-BOTS/data/ai-device-auth/creds.json';
const creds = JSON.parse(fs.readFileSync(file, 'utf8'));
console.log('me:', JSON.stringify(creds.me || null));
const info = JSON.parse(fs.readFileSync('/home/ubuntu/CLIENTS-AI-BOTS/data/ai-device.json', 'utf8'));
console.log('saved phone:', info.phone);
