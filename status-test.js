module.paths.push('/home/ubuntu/node_modules');
module.paths.push('/home/ubuntu/status-watcher/node_modules');

const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');

const processedStatusIds = new Set();

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('/home/ubuntu/auth_info_status');
    
    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: true,
        logger: require('pino')({ level: 'silent' })
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect.error instanceof Boom) ? 
                lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut : true;
            if (shouldReconnect) connectToWhatsApp();
        } else if (connection === 'open') {
            console.log('🚀 Status Watcher Bot connected successfully!');
        }
    });

    sock.ev.on('messages.upsert', async (chatUpdate) => {
        try {
            if (chatUpdate.type !== 'notify') return;
            const messages = chatUpdate.messages;
            if (!messages || messages.length === 0) return;

            for (const mec of messages) {
                if (!mec.key || mec.key.remoteJid !== 'status@broadcast') continue;
                if (mec.key.fromMe) continue;
                if (mec.message?.reactionMessage || mec.messageStubType) continue;

                const statusId = mec.key.id;
                const sender = mec.key.participant || mec.key.remoteJid;

                if (processedStatusIds.has(statusId)) continue;
                processedStatusIds.add(statusId);

                console.log(`🔎 [BOT 2] Status Detected from: ${sender}`);
                await new Promise(resolve => setTimeout(resolve, 2500));

                await sock.readMessages([mec.key]);
                console.log(`✅ [BOT 2] Marked as READ for: ${sender}`);

                await sock.sendMessage('status@broadcast', {
                    react: { text: '✨', key: mec.key }
                }, { statusJidList: [sender] });
                console.log(`✨ [BOT 2] Status REACTED for: ${sender}`);

                setTimeout(() => processedStatusIds.delete(statusId), 24 * 60 * 60 * 1000);
            }
        } catch (err) {
            console.error("❌ Operational Error:", err);
        }
    });
}

connectToWhatsApp();
