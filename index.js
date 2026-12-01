const {
default: makeWASocket,
useMultiFileAuthState,
DisconnectReason,
Browsers
} = require("@whiskeysockets/baileys");
const P = require("pino");
const path = require("path");

const AUTH_DIR = path.join(\_\_dirname, "auth_info_baileys_2");
const VIEW_DELAY = 1700;
const MORPH_DELAY = 4000;

const EMOJIS = ["🤫", "✨", "🚀", "🔥", "🔮", "🎭", "⚡", "👑", "🌟"];
const queue = [];
const queued = new Set();
let processing = false;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startBot() {
console.log("[BOOT] Loading existing session:", AUTH_DIR);
const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

```
const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    passive: false,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    logger: P({ level: "fatal" })
});

sock.ev.on("creds.update", saveCreds);

sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
        console.log("[ONLINE] Status emoji morpher connected.");
    } else if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        console.error("[DISCONNECTED]", code ?? "unknown",
            lastDisconnect?.error?.message ?? "");

        if (code !== DisconnectReason.loggedOut) {
            setTimeout(() => {
                startBot().catch(err => console.error("[RECONNECT ERROR]", err));
            }, 5000);
        } else {
            console.error("[AUTH] Logged out. Session files have been preserved.");
        }
    }
});

async function processQueue() {
    if (processing) return;
    processing = true;

    try {
        while (queue.length) {
            const { key, id, participant } = queue.shift();

            try {
                console.log("[STATUS] Processing:", id, "from:", participant || "unknown");

                await sock.readMessages([key]);
                console.log("[READ] Request sent for", id);
                await wait(VIEW_DELAY);

                for (const emoji of EMOJIS) {
                    console.log("[REACTION] Sending", emoji, "for", id);

                    const result = await sock.sendMessage(
                        "status@broadcast",
                        { react: { text: emoji, key } },
                        { statusJidList: participant ? [participant] : [] }
                    );

                    console.log("[REACTION] Request returned:", emoji,
                        "messageId:", result?.key?.id ?? "none");

                    await wait(MORPH_DELAY);
                }

                console.log("[MORPH COMPLETE]", id);
            } catch (err) {
                console.error("[MORPH ERROR]", id, err?.message ?? err);
            } finally {
                queued.delete(id);
            }
        }
    } finally {
        processing = false;
    }
}

sock.ev.on("messages.upsert", ({ messages }) => {
    for (const msg of messages ?? []) {
        if (!msg?.message || msg.key?.remoteJid !== "status@broadcast") continue;
        if (msg.key.fromMe) continue;

        const id = msg.key.id;
        if (!id || queued.has(id)) continue;

        const participant = msg.key.participant || "";
        queued.add(id);
        queue.push({ key: msg.key, id, participant });
        console.log("[STATUS] Queued:", id, "queue length:", queue.length);
    }

    void processQueue();
});
```

}

startBot().catch(err => {
console.error("[FATAL]", err);
process.exitCode = 1;
});
