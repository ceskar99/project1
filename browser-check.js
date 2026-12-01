'use strict';
const b = require('@whiskeysockets/baileys');
const browsers = b.Browsers || {};
console.log('Browsers keys:', Object.keys(browsers).join(', '));
for (const key of Object.keys(browsers)) {
    const fn = browsers[key];
    if (typeof fn === 'function') {
        try {
            console.log(key + ':', JSON.stringify(fn('AI Assistant')));
        } catch (e) {
            console.log(key + ': ERROR ' + e.message);
        }
    }
}
