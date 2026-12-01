'use strict';
const fs = require('fs');
const root = '/home/ubuntu/CLIENTS-AI-BOTS';
const recipient = '254111742447';

const envFile = root + '/.env';
const env = fs.readFileSync(envFile, 'utf8');
const nextEnv = /^OWNER_NUMBER=.*$/m.test(env)
    ? env.replace(/^OWNER_NUMBER=.*$/m, 'OWNER_NUMBER=' + recipient)
    : env + '\nOWNER_NUMBER=' + recipient + '\n';
fs.writeFileSync(envFile, nextEnv);

const infoFile = root + '/data/ai-device.json';
const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
info.linkedPhone = info.linkedPhone || info.phone || null;
info.reportPhone = recipient;
delete info.phone;
info.reportRecipientUpdatedAt = new Date().toISOString();
fs.writeFileSync(infoFile, JSON.stringify(info, null, 2) + '\n');
console.log('report recipient set to ' + recipient + '; linked account kept as ' + info.linkedPhone);
