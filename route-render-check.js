'use strict';
const handlers = {};
const app = {
    get(path, ...fns) { handlers[path] = fns[fns.length - 1]; },
    post(path, ...fns) { handlers['POST ' + path] = fns[fns.length - 1]; }
};

const config = require('/home/ubuntu/CLIENTS-AI-BOTS/config/assistant.json');
const taxonomy = require('/home/ubuntu/dashboard/assistant-taxonomy.js');

function h(value) {
    return String(value === undefined || value === null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function statusBadge(label, tone) { return '<span class="badge ' + tone + '">' + h(label) + '</span>'; }
function clientIcon() { return '<span aria-hidden="true">✓</span>'; }
function page(body) { return body; }
function clientLayout(active, body) { return body; }
function brand() { return ''; }
function adminNav() { return ''; }
function noopNext(req, res, next) { next(); }

const db = {
    prepare() {
        return {
            get() {
                return { id: 1, client_name: 'rendercheck', display_name: 'Render Check', phone: '254700000000' };
            }
        };
    }
};

const aiPlatform = {
    assistantConfig() { return config; },
    get() { return { usage: { days: { '2026-11-23': 4 }, months: { '2026-11': 9 } } }; },
    getOrder() { return { type: 'Individual', keyMode: 'ceskode', quote: { monthly: 350 }, savedAt: '2026-11-23' }; },
    walletBalance() { return { balance: 350, credited: 350, spent: 0, rate: 0.33 }; },
    creditWallet() { return Promise.resolve({ ok: true, balance: 350 }); },
    provision() { return {}; },
    startTrial() { return {}; },
    saveOrder() { return { quote: { monthly: 344 }, keyMode: 'ceskode' }; },
    setKey() { return {}; },
    applySettings() { return {}; },
    messageReport() {
        return {
            date: '2026-11-23', month: '2026-11', rows: [],
            totals: { today: 0, month: 0, charge: 0, balance: 350, byMode: { byok: 0 } },
            chargeLabel: config.keyModes.ceskode.chargeLabel
        };
    },
    reportState() { return { sent: false }; },
    sendDailyReport() { return Promise.resolve({ sent: true }); },
    deviceStatus() {
        return {
            label: 'AI Assistant', browser: 'Web', state: 'qr', qrAvailable: true,
            linkedPhone: '254732055449', reportPhone: '254111742447', phone: '254111742447'
        };
    },
    deviceQR() { return { text: 'QRTEST' }; },
    pairDevice() { return Promise.resolve({ code: 'ABC123', phone: '254700000000' }); },
    verifierStatus() {
        return {
            label: 'CESKODE Verifier', browser: 'Web', state: 'connected',
            mode: 'existing-session-bridge', pm2Process: 'bot-verifier',
            authDir: '/home/ubuntu/CLIENTS-BOTS/clients/verifier',
            inbox: '/home/ubuntu/CLIENTS-BOTS/data/verifier/mobile-send-inbox',
            linkedPhone: '254748737422', phone: '254748737422',
            reportRecipient: '254111742447', qrAvailable: false,
            lastDelivery: { ok: true, at: 1763900000000, error: '', msgId: 'ABC123' }
        };
    },
    verifierQR() { return null; },
    pairVerifier() { return Promise.reject(new Error('Pairing is disabled for the reused bot-verifier session.')); }
};

const assistantLink = {
    start() { return Promise.resolve({ ok: true, mode: 'code', code: 'ABC12345', phone: '254700000000' }); },
    status() { return Promise.resolve({ state: 'code', code: 'ABC12345', phone: '254700000000' }); }
};

require('/home/ubuntu/dashboard/assistant-routes.js')({
    app, db, page, brand, clientLayout, escapeHtml: h, statusBadge, clientIcon,
    audit() { }, rateLimit() { return noopNext; }, requireClient: noopNext,
    aiPlatform, taxonomy, assistantLink,
    clientServiceContext() { return { provisioned: true, subscriptionActive: true, suspended: false }; }
});

require('/home/ubuntu/dashboard/assistant-admin-routes.js')({
    app, page, brand, adminNav, escapeHtml: h, statusBadge,
    audit() { }, requireAdmin: noopNext, aiPlatform,
    QRCode: { toDataURL: async () => 'data:image/png;base64,TEST' }
});

function render(path, req) {
    let html = '';
    handlers[path](req, { send(value) { html = value; } });
    return html;
}
async function renderAsync(path, req) {
    let html = '';
    await handlers[path](req, { send(value) { html = value; } });
    return html;
}

let pass = 0;
let fail = 0;
function check(label, condition) {
    if (condition) { pass++; console.log('  ok  ' + label); }
    else { fail++; console.error('FAIL  ' + label); }
}

(async () => {
    const wizard = render('/assistant/setup', {
        session: { clientId: 1, clientName: 'rendercheck' },
        query: { trial: '1' }
    });
    const link = await renderAsync('/assistant/link', {
        session: { clientId: 1, clientName: 'rendercheck' },
        query: { msg: 'saved' }
    });
    const report = await renderAsync('/admin/ai-report', { query: {} });
    const device = await renderAsync('/admin/ai-device', { query: {} });
    const verifier = await renderAsync('/admin/ai-verifier', { query: {} });

    check('wizard form renders', wizard.includes('id="assistantSetupForm"'));
    check('wizard functionality picker renders', wizard.includes('id="categorySelect"') && wizard.includes('id="useCaseSelect"'));
    check('wizard live quote renders', wizard.includes('id="quoteMonthly"'));
    check('wizard key modes render', wizard.includes('name="keyMode"') && wizard.includes('name="byokKey"'));
    check('wizard personality fields render', wizard.includes('name="assistantName"') && wizard.includes('name="personality"') && wizard.includes('name="tone"'));
    check('wizard knowledge fields render', wizard.includes('name="businessInfo"') && wizard.includes('name="knowledgeNotes"') && wizard.includes('name="faq"') && wizard.includes('name="customInstructions"'));
    check('wizard escalation and safety fields render', wizard.includes('name="escalationRules"') && wizard.includes('name="neverSay"'));
    check('wizard example replies render', wizard.includes('name="exampleReplies"'));
    check('wizard links to post-save linking step', wizard.includes('id="linkingCard"') && wizard.includes('/assistant/link'));
    check('wizard explains behaviour can change later', wizard.includes('change the assistant’s behaviour') && wizard.includes('add functionality'));
    check('link page renders pairing code and QR choices', link.includes('id="startCode"') && link.includes('id="startQr"'));
    check('link page renders pairing code result', link.includes('ABC12345'));
    check('link page explains future changes', link.includes('You can still change things later') && link.includes('change the assistant’s behaviour'));
    check('link page isolates assistant device', link.includes('AI Assistant (Web)') && link.includes('does not change or replace your Status Viewer bot'));
    check('wizard exact CESKODE charge label', wizard.includes('KSh 0.33 per message sent by the assistant'));
    check('wizard fixed individual and business prices', wizard.includes('baseIndividual') && wizard.includes('baseBusiness') && wizard.includes('500'));
    check('wizard shows prepaid balance', wizard.includes('Prepaid balance'));
    check('wizard BYOK creation links render', wizard.includes('aistudio.google.com/app/apikey') && wizard.includes('openrouter.ai/keys') && wizard.includes('console.groq.com/keys') && wizard.includes('console.mistral.ai/api-keys'));
    check('admin report page renders', report.includes('Message report') && report.includes('/admin/ai-report/send'));
    check('admin device page renders label', device.includes('AI Assistant') && device.includes('not Ubuntu Chrome'));
    check('admin device page renders web class', device.includes('(Web)') && !device.includes('(Android)'));
    check('admin device page separates linked account and report recipient', device.includes('Linked WhatsApp account') && device.includes('Admin report recipient') && device.includes('254111742447'));
    check('admin device QR renders', device.includes('data:image/png;base64,TEST'));
    check('admin verifier page renders existing session', verifier.includes('Verifier session') && verifier.includes('bot-verifier') && verifier.includes('CLIENTS-BOTS/clients/verifier') && verifier.includes('254111742447'));
    check('admin verifier page has no QR or pairing form', !verifier.includes('/admin/ai-verifier/pair') && !verifier.includes('data:image/png;base64,TEST') && !verifier.includes('Get pairing code'));

    console.log('\n' + pass + ' passed, ' + fail + ' failed.');
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.error('Route render check crashed: ' + (e.stack || e.message));
    process.exit(1);
});
