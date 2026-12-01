'use strict';
const fs = require('fs');
const root = '/home/ubuntu/CLIENTS-AI-BOTS';
const creds = JSON.parse(fs.readFileSync(root + '/data/ai-device-auth/creds.json', 'utf8'));
const id = String((creds.me && creds.me.id) || '');
const phone = id.split('@')[0].split(':')[0].replace(/\D/g, '');
if (phone.length < 8 || phone.length > 15) throw new Error('Could not derive a valid phone from JID: ' + id);

const infoFile = root + '/data/ai-device.json';
const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
info.phone = phone;
info.ownerPhoneCorrectedAt = new Date().toISOString();
fs.writeFileSync(infoFile, JSON.stringify(info, null, 2) + '\n');

const envFile = root + '/.env';
const env = fs.readFileSync(envFile, 'utf8');
const next = /^OWNER_NUMBER=.*$/m.test(env)
    ? env.replace(/^OWNER_NUMBER=.*$/m, 'OWNER_NUMBER=' + phone)
    : env + '\nOWNER_NUMBER=' + phone + '\n';
fs.writeFileSync(envFile, next);
console.log('corrected owner number to ' + phone);
