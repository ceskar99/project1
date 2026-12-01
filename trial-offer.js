#!/usr/bin/env node
// Queue a WhatsApp button card offering a free trial to an existing client.
// The trial stays "available" until the client taps "Use free trial".
const fs = require('fs');
const path = require('path');

const [, , nameRaw, daysRaw] = process.argv;
const name = String(nameRaw || '').trim();
if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    console.error('Usage: node trial-offer.js <name> [days]');
    process.exit(1);
}

const root = __dirname;
const clientDir = path.join(root, 'clients', name);
if (!fs.existsSync(clientDir)) {
    console.error(`No such client: ${name}`);
    process.exit(1);
}

const days = Math.max(1, Math.min(30, Number(daysRaw) || 2));
const dataDir = path.join(root, 'data', name);
const trialFile = path.join(dataDir, 'trial.json');
const queueFile = path.join(dataDir, 'ui-queue.json');
fs.mkdirSync(dataDir, { recursive: true });

const now = Date.now();
let current = null;
try { current = JSON.parse(fs.readFileSync(trialFile, 'utf8')); } catch {}
if (current && current.status === 'active' && Number(current.until) > now) {
    const until = new Date(Number(current.until)).toISOString().slice(0, 10);
    console.log(`${name} already has an active free trial until ${until}. No new offer queued.`);
    process.exit(0);
}

let basePlan = 'basic';
try { basePlan = fs.readFileSync(path.join(root, 'plans', name), 'utf8').trim() || basePlan; } catch {}

fs.writeFileSync(trialFile, JSON.stringify({
    status: 'available',
    days,
    offeredAt: now,
    source: 'admin',
    basePlan: (current && current.basePlan) || basePlan
}, null, 2) + '\n');

let queue = [];
try {
    const parsed = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    if (Array.isArray(parsed)) queue = parsed;
} catch {}

queue.push({
    id: now.toString(36) + Math.random().toString(36).slice(2, 7),
    type: 'buttons',
    text: `Admin extended your free trial: ${days} day(s).\n\nIt is ready but not started yet. Tap when you want to use it.`,
    buttons: [
        { id: `USE_TRIAL:${name}`, text: 'Use free trial' },
        { id: `TRIAL_STATUS:${name}`, text: 'Trial status' }
    ],
    footer: 'CESKODE'
});
fs.writeFileSync(queueFile, JSON.stringify(queue));

console.log(`Trial offer queued for ${name}: ${days} day(s). They can tap "Use free trial".`);
