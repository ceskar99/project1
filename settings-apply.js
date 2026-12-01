'use strict';
/**
 * CESKODE live settings apply channel.
 *
 * Why this exists:
 *   bot.js loads settings.json once at start and has no reload path, so an
 *   external file write is invisible to the running bot and is later
 *   overwritten by the bot's own saveSettings(). This module gives the
 *   dashboard/API a safe way to change settings on a *running* bot.
 *
 * Protocol (per client, mirrors the existing verify-inbox pattern):
 *   data/<NAME>/apply-inbox/<id>.json   { id, ops:[{key,value}], expiresAt, source }
 *   data/<NAME>/apply-outbox/<id>.json  { id, ok, applied, rejected, at }
 *
 * Guarantees:
 *   - only allowlisted keys from settings-schema.js
 *   - every op validated; a job is all-or-nothing
 *   - unknown keys and plan-gated keys are rejected, never silently ignored
 *   - expired or malformed jobs are discarded
 *   - the bot's in-memory object is updated and persisted atomically
 *   - an audit trail is written to settings-history.json
 *   - no shell, no PM2, no arbitrary keys, no auth files
 */

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-f0-9]{16}$/;
const MAX_OPS = 40;
const MAX_JOB_AGE_MS = 10 * 60 * 1000;

function ensureDir(dir) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { }
    try { fs.chmodSync(dir, 0o700); } catch (e) { }
}

function writeJsonAtomic(file, value) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { return null; }
}

/**
 * Pure part: validate and stage a list of ops. Does not mutate anything.
 * Returns { ok, staged, rejected }.
 */
function stageOps(schema, ops, ctx) {
    const staged = [];
    const rejected = [];
    if (!Array.isArray(ops) || ops.length === 0) {
        return { ok: false, staged: [], rejected: [{ key: '*', error: 'No settings were supplied.' }] };
    }
    if (ops.length > MAX_OPS) {
        return { ok: false, staged: [], rejected: [{ key: '*', error: 'Too many settings in one request.' }] };
    }
    for (const op of ops) {
        if (!op || typeof op !== 'object' || typeof op.key !== 'string') {
            rejected.push({ key: '*', error: 'Malformed setting entry.' });
            continue;
        }
        const result = schema.validate(op.key, op.value, ctx);
        if (!result.ok) {
            rejected.push({ key: op.key, error: result.error });
            continue;
        }
        staged.push({ key: op.key, value: result.value, writes: result.writes });
    }
    return { ok: rejected.length === 0, staged, rejected };
}

function createApplier(options) {
    const opts = options || {};
    const dataDir = opts.dataDir;
    const schema = opts.schema;
    const getSettings = opts.getSettings;
    const saveSettings = opts.saveSettings;
    const getContext = opts.getContext || (() => ({}));

    if (!dataDir || !schema || typeof getSettings !== 'function' || typeof saveSettings !== 'function') {
        throw new Error('createApplier needs dataDir, schema, getSettings and saveSettings.');
    }

    const inbox = path.join(dataDir, 'apply-inbox');
    const outbox = path.join(dataDir, 'apply-outbox');
    const historyFile = path.join(dataDir, 'settings-history.json');

    ensureDir(inbox);
    ensureDir(outbox);

    let running = false;
    let timer = null;

    function recordHistory(entry) {
        let list = readJson(historyFile);
        if (!Array.isArray(list)) list = [];
        list.unshift(entry);
        if (list.length > 200) list = list.slice(0, 200);
        try { writeJsonAtomic(historyFile, list); } catch (e) { }
    }

    /** Apply one job object. Returns the result object (also used by tests). */
    function applyJob(job) {
        const at = Date.now();
        const ctx = Object.assign({ now: at }, getContext());

        if (!job || typeof job !== 'object') {
            return { ok: false, applied: [], rejected: [{ key: '*', error: 'Malformed job.' }], at };
        }
        if (!Number.isFinite(job.expiresAt) || job.expiresAt <= at) {
            return { ok: false, applied: [], rejected: [{ key: '*', error: 'This request expired. Reload and try again.' }], at };
        }
        if (job.expiresAt > at + MAX_JOB_AGE_MS + 60 * 1000) {
            return { ok: false, applied: [], rejected: [{ key: '*', error: 'Invalid expiry.' }], at };
        }

        const staged = stageOps(schema, job.ops, ctx);
        if (!staged.ok) {
            return { ok: false, applied: [], rejected: staged.rejected, at };
        }

        const settings = getSettings();
        const applied = [];
        const before = {};
        for (const item of staged.staged) {
            for (const [key, value] of Object.entries(item.writes)) {
                if (!(key in before)) before[key] = settings[key];
                settings[key] = value;
            }
            applied.push({ key: item.key, value: item.value });
        }

        try {
            saveSettings();
        } catch (e) {
            // Roll back in-memory changes so memory and disk stay consistent.
            for (const [key, value] of Object.entries(before)) {
                if (value === undefined) delete settings[key];
                else settings[key] = value;
            }
            return {
                ok: false,
                applied: [],
                rejected: [{ key: '*', error: 'Could not save settings: ' + (e && e.message ? e.message : 'unknown error') }],
                at
            };
        }

        recordHistory({
            at,
            source: typeof job.source === 'string' ? job.source.slice(0, 40) : 'api',
            ok: true,
            ops: applied.map((a) => ({ key: a.key, value: a.value, previous: before[a.key] === undefined ? null : before[a.key] }))
        });

        return { ok: true, applied, rejected: [], at };
    }

    function drainOnce() {
        if (running) return;
        running = true;
        try {
            let files = [];
            try {
                files = fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).sort();
            } catch (e) { return; }

            for (const name of files) {
                const id = name.slice(0, -5);
                if (!ID_RE.test(id)) {
                    try { fs.unlinkSync(path.join(inbox, name)); } catch (e) { }
                    continue;
                }
                const file = path.join(inbox, name);
                const claim = file + '.processing';
                try { fs.renameSync(file, claim); }
                catch (e) { continue; }

                let result;
                try {
                    const job = readJson(claim);
                    if (!job || job.id !== id) {
                        result = { ok: false, applied: [], rejected: [{ key: '*', error: 'Job id mismatch.' }], at: Date.now() };
                    } else {
                        result = applyJob(job);
                    }
                } catch (e) {
                    result = { ok: false, applied: [], rejected: [{ key: '*', error: 'Job failed: ' + (e && e.message ? e.message : 'unknown error') }], at: Date.now() };
                } finally {
                    try { fs.unlinkSync(claim); } catch (e) { }
                }

                try { writeJsonAtomic(path.join(outbox, id + '.json'), Object.assign({ id }, result)); } catch (e) { }
            }
        } finally {
            running = false;
        }
    }

    function start(intervalMs) {
        if (timer) return;
        const every = Math.max(500, Number(intervalMs) || 1200);
        timer = setInterval(drainOnce, every);
        if (timer.unref) timer.unref();
        drainOnce();
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return { applyJob, drainOnce, start, stop, inbox, outbox };
}

module.exports = { createApplier, stageOps };
