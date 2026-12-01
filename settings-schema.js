'use strict';
/**
 * CESKODE settings schema — single source of truth.
 *
 * Consumed by:
 *   - bot.js            (validates every change before it is applied)
 *   - dashboard API     (builds the settings screen, validates again)
 *   - docs / Android    (generated from /api/mobile/settings/schema)
 *
 * Rules:
 *   - No dependencies, no I/O.
 *   - Every key is client-specific and lives in data/<client>/settings.json.
 *   - `writes` is what actually lands in settings.json; it exists so that one
 *     user-facing setting can update more than one internal key atomically
 *     (e.g. antidelete + antideleteStatus, text4 + legacy sayHi).
 */

const EMOJI_RE = /^[\p{Extended_Pictographic}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]+$/u;

function graphemes(value) {
    const text = String(value == null ? '' : value);
    try {
        return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
    } catch (e) {
        return [...text].length;
    }
}

function ok(value, writes) {
    return { ok: true, value, writes: writes || { } };
}

function fail(error) {
    return { ok: false, error };
}

function digitsOnly(list) {
    if (!Array.isArray(list)) return null;
    const out = [];
    for (const item of list) {
        const digits = String(item == null ? '' : item).replace(/\D/g, '');
        if (digits.length < 7 || digits.length > 15) return null;
        if (!out.includes(digits)) out.push(digits);
    }
    return out;
}

const THEMES = ['love', 'business', 'faith', 'motivation', 'swahili'];
const FONTS = ['bold', 'italic', 'bolditalic', 'script', 'typewriter', 'smallcaps', 'fraktur', 'off', 'plain'];
const FAKE_MODES = ['off', 'typing', 'recording', 'both'];
const CALL_MODES = ['off', 'all', 'only', 'except'];
const WEEKDAYS = ['all', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const TEXT_MAX = 24;

const SETTINGS = [
    {
        key: 'enabled',
        category: 'control',
        label: 'Status automation',
        description: 'Master switch. When off, the bot stays connected but stops reacting to statuses.',
        type: 'boolean',
        default: true,
        dangerous: true,
        validate(value) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            return ok(value, { enabled: value });
        }
    },
    {
        key: 'pausedUntil',
        category: 'control',
        label: 'Pause',
        description: 'Temporarily stop reacting. 0 means not paused. Maximum 72 hours.',
        type: 'timestamp',
        default: 0,
        dangerous: true,
        validate(value, ctx) {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0) return fail('Must be 0 or a timestamp.');
            if (n === 0) return ok(0, { pausedUntil: 0 });
            const now = (ctx && ctx.now) || Date.now();
            if (n <= now) return fail('The pause must end in the future.');
            if (n > now + 72 * 3600 * 1000) return fail('A pause cannot exceed 72 hours.');
            return ok(n, { pausedUntil: n });
        }
    },
    {
        key: 'vacationUntil',
        category: 'control',
        label: 'Vacation ends',
        description: 'Automatically resume reactions after a vacation. 0 means no vacation is scheduled.',
        type: 'timestamp',
        default: 0,
        validate(value, ctx) {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0) return fail('Must be 0 or a timestamp.');
            if (n === 0) return ok(0, { vacationUntil: 0 });
            const now = (ctx && ctx.now) || Date.now();
            if (n <= now) return fail('The resume time must be in the future.');
            if (n > now + 60 * 86400 * 1000) return fail('A vacation cannot exceed 60 days.');
            return ok(n, { vacationUntil: n, enabled: false });
        }
    },
    {
        key: 'dailyCap',
        category: 'status',
        label: 'Daily reaction limit',
        description: 'Maximum statuses reacted to per day. 0 means no limit.',
        type: 'integer',
        default: 0,
        min: 0,
        max: 1000,
        unit: 'statuses',
        validate(value) {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 0 || n > 1000) return fail('Use a whole number from 0 to 1000.');
            return ok(n, { dailyCap: n });
        }
    },
    {
        key: 'quiet',
        category: 'status',
        label: 'Quiet hours',
        description: 'No reactions during these hours (Nairobi time). Set to null to turn off.',
        type: 'hour-range',
        default: null,
        validate(value) {
            if (value === null || value === undefined) return ok(null, { quiet: null });
            if (!Array.isArray(value) || value.length !== 2) return fail('Send a start hour and an end hour.');
            const a = Number(value[0]);
            const b = Number(value[1]);
            const valid = Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= 23 && b >= 0 && b <= 23 && a !== b;
            if (!valid) return fail('Hours must be whole numbers from 0 to 23 and must differ.');
            return ok([a, b], { quiet: [a, b] });
        }
    },
    {
        key: 'emojis',
        category: 'status',
        label: 'Reaction emojis',
        description: 'Between 2 and 10 emojis. Set to null to restore the defaults.',
        type: 'emoji-list',
        default: null,
        validate(value) {
            if (value === null || value === undefined) return ok(null, { emojis: null });
            if (!Array.isArray(value)) return fail('Send a list of emojis.');
            const list = value.map((e) => String(e == null ? '' : e).trim()).filter(Boolean);
            if (list.length < 2 || list.length > 10) return fail('Use between 2 and 10 emojis.');
            if (list.some((e) => graphemes(e) > 3 || !EMOJI_RE.test(e))) return fail('Every entry must be an emoji.');
            return ok(list, { emojis: list });
        }
    },
    {
        key: 'delay',
        category: 'status',
        label: 'Delay between reactions',
        description: 'Seconds to wait between reactions in one status. Lower looks faster, higher looks more human.',
        type: 'number',
        default: 4,
        min: 2,
        max: 15,
        unit: 'seconds',
        validate(value) {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 2 || n > 15) return fail('Use a number from 2 to 15 seconds.');
            return ok(n, { delay: n });
        }
    },
    {
        key: 'maxAge',
        category: 'status',
        label: 'Ignore old statuses',
        description: 'Statuses older than this are skipped when they arrive.',
        type: 'integer',
        default: 60,
        min: 20,
        max: 300,
        unit: 'seconds',
        validate(value) {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 20 || n > 300) return fail('Use a whole number from 20 to 300 seconds.');
            return ok(n, { maxAge: n });
        }
    },
    {
        key: 'theme',
        category: 'status',
        label: 'Message theme',
        description: 'Word pool used for the automatic lines. Null uses time-aware defaults.',
        type: 'enum',
        default: null,
        options: THEMES,
        allowNull: true,
        validate(value) {
            if (value === null || value === undefined) return ok(null, { theme: null });
            const t = String(value).toLowerCase();
            if (!THEMES.includes(t)) return fail('Choose one of: ' + THEMES.join(', ') + '.');
            return ok(t, { theme: t });
        }
    },
    {
        key: 'font',
        category: 'status',
        label: 'Text style',
        description: 'Unicode style applied to reaction text. "fraktur" may show as boxes on some phones.',
        type: 'enum',
        default: 'italic',
        options: FONTS,
        validate(value) {
            const f = String(value == null ? '' : value).toLowerCase();
            if (!FONTS.includes(f)) return fail('Choose one of: ' + FONTS.join(', ') + '.');
            return ok(f, { font: f });
        }
    },
    {
        key: 'sigEmoji',
        category: 'status',
        label: 'Signature emoji',
        description: 'One or two emojis appended to every reaction. Null removes it.',
        type: 'emoji',
        default: null,
        validate(value) {
            if (value === null || value === undefined || value === '') return ok(null, { sigEmoji: null });
            const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(String(value).replace(/\s+/g, ''))].map((x) => x.segment);
            if (parts.length < 1 || parts.length > 2) return fail('Send one or two emojis.');
            if (!parts.every((p) => /\p{Extended_Pictographic}/u.test(p))) return fail('Send only emojis.');
            return ok(parts.join(''), { sigEmoji: parts.join('') });
        }
    },
    {
        key: 'text4',
        category: 'status',
        label: 'Custom line 1',
        description: 'First editable reaction line. Available on Standard and Premium.',
        type: 'text',
        default: null,
        maxLength: TEXT_MAX,
        plan: 'standard',
        validate(value, ctx) {
            if (ctx && ctx.plan === 'basic') return fail('Editing reaction text is available on Standard and Premium.');
            if (value === null || value === undefined || value === '') return ok(null, { text4: null, sayHi: null });
            const text = String(value).trim().replace(/\s+/g, ' ');
            if (!text) return ok(null, { text4: null, sayHi: null });
            if (graphemes(text) > TEXT_MAX) return fail('Use at most ' + TEXT_MAX + ' characters.');
            return ok(text, { text4: text, sayHi: null });
        }
    },
    {
        key: 'text5',
        category: 'status',
        label: 'Custom line 2',
        description: 'Second editable reaction line. Available on Standard and Premium.',
        type: 'text',
        default: null,
        maxLength: TEXT_MAX,
        plan: 'standard',
        validate(value, ctx) {
            if (ctx && ctx.plan === 'basic') return fail('Editing reaction text is available on Standard and Premium.');
            if (value === null || value === undefined || value === '') return ok(null, { text5: null });
            const text = String(value).trim().replace(/\s+/g, ' ');
            if (!text) return ok(null, { text5: null });
            if (graphemes(text) > TEXT_MAX) return fail('Use at most ' + TEXT_MAX + ' characters.');
            return ok(text, { text5: text });
        }
    },
    {
        key: 'text6',
        category: 'status',
        label: 'Custom line 3',
        description: 'Third editable reaction line. Premium only.',
        type: 'text',
        default: null,
        maxLength: TEXT_MAX,
        plan: 'premium',
        validate(value, ctx) {
            if (!ctx || ctx.plan !== 'premium') return fail('A third editable line is a Premium feature.');
            if (value === null || value === undefined || value === '') return ok(null, { text6: null });
            const text = String(value).trim().replace(/\s+/g, ' ');
            if (!text) return ok(null, { text6: null });
            if (graphemes(text) > TEXT_MAX) return fail('Use at most ' + TEXT_MAX + ' characters.');
            return ok(text, { text6: text });
        }
    },
    {
        key: 'smart',
        category: 'status',
        label: 'Smart mode',
        description: 'Reads each status and writes the final line with AI. Premium only, and needs the server AI key.',
        type: 'boolean',
        default: true,
        plan: 'premium',
        validate(value, ctx) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            if (ctx && ctx.plan !== 'premium') return fail('Smart mode is a Premium feature.');
            if (value && ctx && !ctx.hasAI) return fail('Smart mode is not available on this server yet.');
            return ok(value, { smart: value });
        }
    },
    {
        key: 'alwaysOnline',
        category: 'presence',
        label: 'Always online',
        description: 'Keeps your WhatsApp presence set to online. Affects what contacts see, not the connection itself.',
        type: 'boolean',
        default: true,
        validate(value) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            return ok(value, { alwaysOnline: value });
        }
    },
    {
        key: 'fakeMode',
        category: 'presence',
        label: 'Fake typing / recording',
        description: 'Shows "typing" or "recording" to contacts who message you.',
        type: 'enum',
        default: 'off',
        options: FAKE_MODES,
        validate(value) {
            const v = String(value == null ? '' : value).toLowerCase();
            if (!FAKE_MODES.includes(v)) return fail('Choose one of: ' + FAKE_MODES.join(', ') + '.');
            return ok(v, { fakeMode: v });
        }
    },
    {
        key: 'antidelete',
        category: 'messages',
        label: 'Anti-delete',
        description: 'Copies deleted messages and statuses into your own chat before they disappear.',
        type: 'boolean',
        default: true,
        dangerous: true,
        validate(value) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            return ok(value, { antidelete: value, antideleteStatus: value });
        }
    },
    {
        key: 'viewOnce',
        category: 'messages',
        label: 'Save view-once media',
        description: 'Copies view-once photos, videos and voice notes into your own chat. Premium only.',
        type: 'boolean',
        default: true,
        plan: 'premium',
        validate(value, ctx) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            if (ctx && ctx.plan !== 'premium') return fail('View-once capture is a Premium feature.');
            return ok(value, { viewOnce: value });
        }
    },
    {
        key: 'blocked',
        category: 'privacy',
        label: 'Ignored contacts',
        description: 'The bot will not react to statuses from these numbers. This is not a WhatsApp block.',
        type: 'phone-list',
        default: [],
        validate(value) {
            if (!Array.isArray(value)) return fail('Send a list of phone numbers.');
            const list = digitsOnly(value);
            if (!list) return fail('Each number must be 7 to 15 digits.');
            if (list.length > 200) return fail('Too many numbers.');
            return ok(list, { blocked: list });
        }
    },
    {
        key: 'vip',
        category: 'privacy',
        label: 'VIP contacts',
        description: 'Contacts that are always reacted to when VIP-only mode is on.',
        type: 'phone-list',
        default: [],
        validate(value) {
            if (!Array.isArray(value)) return fail('Send a list of phone numbers.');
            const list = digitsOnly(value);
            if (!list) return fail('Each number must be 7 to 15 digits.');
            if (list.length > 200) return fail('Too many numbers.');
            return ok(list, { vip: list });
        }
    },
    {
        key: 'vipOnly',
        category: 'privacy',
        label: 'VIP-only mode',
        description: 'Only react to VIP contacts.',
        type: 'boolean',
        default: false,
        validate(value) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            return ok(value, { vipOnly: value });
        }
    },
    {
        key: 'callReject',
        category: 'calls',
        label: 'Call rejection',
        description: 'Automatically reject calls. Modes: off, all, only (reject the listed numbers), except (reject everyone else).',
        type: 'object',
        default: { mode: 'off', numbers: [], day: 'all', from: null, to: null },
        validate(value) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('Send a call rejection object.');
            const mode = String(value.mode == null ? 'off' : value.mode).toLowerCase();
            if (!CALL_MODES.includes(mode)) return fail('Mode must be one of: ' + CALL_MODES.join(', ') + '.');
            const numbers = digitsOnly(Array.isArray(value.numbers) ? value.numbers : []);
            if (!numbers) return fail('Each number must be 7 to 15 digits.');
            if (numbers.length > 200) return fail('Too many numbers.');
            const day = String(value.day == null ? 'all' : value.day).toLowerCase();
            if (!WEEKDAYS.includes(day)) return fail('Day must be "all" or a weekday name.');
            const parseHour = (v) => {
                if (v === null || v === undefined || v === '') return null;
                const n = Number(v);
                return Number.isInteger(n) && n >= 0 && n <= 23 ? n : NaN;
            };
            const from = parseHour(value.from);
            const to = parseHour(value.to);
            if (Number.isNaN(from) || Number.isNaN(to)) return fail('Hours must be 0 to 23.');
            if ((from === null) !== (to === null)) return fail('Set both the start and end hour, or neither.');
            if ((mode === 'only' || mode === 'except') && numbers.length === 0) {
                return fail('Add at least one number for this mode.');
            }
            const out = { mode, numbers, day, from, to };
            return ok(out, { callReject: out });
        }
    },
    {
        key: 'credit',
        category: 'status',
        label: 'CESKODE signature',
        description: 'Shows the CESKODE credit line on reactions. Managed by CESKODE.',
        type: 'boolean',
        default: true,
        adminOnly: true,
        validate(value) {
            if (typeof value !== 'boolean') return fail('Must be true or false.');
            return ok(value, { credit: value });
        }
    }
];

const BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));

function effectiveDefaults() {
    const out = {};
    for (const s of SETTINGS) out[s.key] = s.default;
    return out;
}

function reactionsPerStatus(plan) {
    return plan === 'basic' ? 3 : 5;
}

/**
 * Validate one setting change.
 * ctx: { plan, hasAI, now }
 */
function validate(key, value, ctx) {
    const def = BY_KEY.get(key);
    if (!def) return fail('Unknown setting: ' + key);
    if (def.adminOnly) return fail('This setting is managed by CESKODE.');
    try {
        const result = def.validate(value, ctx || {});
        if (!result.ok) return result;
        return { ok: true, value: result.value, writes: result.writes || { [key]: result.value } };
    } catch (e) {
        return fail('Validation failed: ' + (e && e.message ? e.message : 'unknown error'));
    }
}

/** Current values, with defaults filled in and aliases resolved. */
function currentValues(settings) {
    const src = settings || {};
    const out = {};
    for (const def of SETTINGS) {
        let value = src[def.key];
        if (value === undefined) value = def.default;
        if (def.key === 'text4' && (value === undefined || value === null) && src.sayHi) value = src.sayHi;
        out[def.key] = value;
    }
    return out;
}

/**
 * Schema for clients. Admin-only keys are omitted entirely.
 * ctx: { plan, hasAI }
 */
function publicSchema(ctx) {
    const c = ctx || {};
    return SETTINGS.filter((s) => !s.adminOnly).map((s) => ({
        key: s.key,
        category: s.category,
        label: s.label,
        description: s.description,
        type: s.type,
        default: s.default,
        options: s.options || null,
        allowNull: !!s.allowNull,
        min: s.min === undefined ? null : s.min,
        max: s.max === undefined ? null : s.max,
        maxLength: s.maxLength === undefined ? null : s.maxLength,
        unit: s.unit || null,
        dangerous: !!s.dangerous,
        plan: s.plan || null,
        available: !s.plan || !c.plan || c.plan === 'premium' || (s.plan === 'standard' && c.plan === 'standard'),
        readOnly: false
    }));
}

module.exports = {
    SETTINGS,
    BY_KEY,
    THEMES,
    FONTS,
    FAKE_MODES,
    CALL_MODES,
    WEEKDAYS,
    TEXT_MAX,
    effectiveDefaults,
    reactionsPerStatus,
    validate,
    currentValues,
    publicSchema
};
