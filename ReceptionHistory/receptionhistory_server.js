// Reception History (server part): remembers what THIS site can hear, when, and how well.
//
// Two feeds:
//   1. Passive  - watches the live data for whatever is tuned and keeps per-frequency stats
//                 (no tuner impact; works even without the command API).
//   2. Sweeps   - on a schedule (or on demand) it sweeps the band on a reference antenna,
//                 records every channel with signal/RDS, then restores the frequency+antenna.
//                 Needs the privileged command path (FM-DX 1.4.x). Scheduled sweeps run ONLY
//                 when nobody is listening and the tuner has been quiet, and abort instantly
//                 (restoring the tuner) if a listener connects.
//
// From the sweeps it builds a "receivable now" list and detects band OPENINGS (a jump in the
// number of receivable stations vs a rolling baseline), optionally alerting via Telegram.
//
// Data: plugins_configs/receptionhistory.json (settings + summary) and
//       plugins_configs/receptionhistory/YYYY-MM-DD.json (per-day sweep detail, auto-pruned).
// Public (only if the public panel is on): GET /receptionhistory/now , /receptionhistory/history?freq=
// Admin: GET /receptionhistory/admin , /receptionhistory/scan/status ,
//        POST /receptionhistory/scan , /scan/cancel , /settings , /clear
//
// Reception History by konvlachos.
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const router = require('../../server/endpoints');
const dataHandler = require('../../server/datahandler');
const storage = require('../../server/storage');
const { logInfo, logWarn } = require('../../server/console');
const api = (() => { try { return require('../../server/plugins_api'); } catch (_) { return null; } })();

const TITLE = '[Reception History]';
const STATE = path.join(__dirname, '../../plugins_configs/receptionhistory.json');
const DAYDIR = path.join(__dirname, '../../plugins_configs/receptionhistory');
const STEP_MS = 200;             // sample period inside a channel probe
const SCAN_SETTLE_MS = 700;      // wait after tuning before reading (no stale reading from the previous channel)
const FREQ_CAP = 500;            // keep stats for at most this many frequencies
const OPENING_CAP = 60;          // keep this many opening events
const COUNT_WINDOW = 20;         // rolling window for the openings baseline
const SCHEDULES = { off: 0, '30': 30, '60': 60, '120': 120, nightly: -1 };

const DEFAULTS = {
    schedule: 'off',             // off | 30 | 60 | 120 | nightly (minutes, or once a night at ~03:00 local)
    scanThreshold: 25,           // dBf: a channel counts as "receivable" at/above this (or if it decodes RDS)
    depthMs: 1200,               // how long to sample each channel during a sweep
    retentionDays: 60,           // prune per-day detail files older than this
    sweepAntenna: 0,             // Z index used as the reference antenna for sweeps
    passiveOnly: false,          // never move the tuner (passive stats only)
    publicPanel: true,           // expose /now and /history to listeners
    quietMinutes: 5,             // a scheduled sweep needs this many minutes with nobody listening
    openingDelta: 8,             // this many stations above the baseline => a band opening
    alertTelegram: false         // send a Telegram message when an opening starts
};

let state = { settings: { ...DEFAULTS }, freqs: {}, openings: [], lastSweep: null, lastSweepTs: 0, totalSweeps: 0, recentCounts: [], lastSweepDay: '' };
try { const j = JSON.parse(fs.readFileSync(STATE, 'utf8')); state = { ...state, ...j, settings: { ...DEFAULTS, ...(j.settings || {}) } }; } catch (_) { /* first run */ }
clampSettings();
const S = () => state.settings;

function clampSettings() {
    const s = state.settings;
    if (!(s.schedule in SCHEDULES)) s.schedule = 'off';
    s.scanThreshold = clampNum(s.scanThreshold, 0, 80, 25);
    s.depthMs = clampNum(s.depthMs, 300, 5000, 1200);
    s.retentionDays = clampNum(s.retentionDays, 1, 365, 60);
    s.sweepAntenna = clampNum(s.sweepAntenna, 0, 3, 0);
    s.quietMinutes = clampNum(s.quietMinutes, 0, 120, 5);
    s.openingDelta = clampNum(s.openingDelta, 1, 100, 8);
    s.passiveOnly = s.passiveOnly === true;
    s.publicPanel = s.publicPanel !== false;
    s.alertTelegram = s.alertTelegram === true;
}
function clampNum(v, lo, hi, dflt) { const n = Number(v); return isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt; }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const cleanIp = ip => String(ip || '').trim().replace(/^::ffff:/, '');
const listeners = () => (storage.connectedUsers || []).filter(u => cleanIp(u.ip) !== '127.0.0.1' && cleanIp(u.ip) !== '::1').length;
const freqKey = f => (f == null ? '' : Number(f).toFixed(1));
const r1 = x => x == null ? null : Math.round(x * 10) / 10;

function saveState() {
    try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE + '.tmp', JSON.stringify(state)); fs.renameSync(STATE + '.tmp', STATE); } catch (_) { /* next time */ }
}

// ---------- tuner helpers (same approach as Antenna Advisor) ----------
const hasCommandApi = () => !!(api && typeof api.sendPrivilegedCommand === 'function');
const currentAntZ = () => { const v = parseInt(String((dataHandler.dataToSend || {}).ant), 10); return isFinite(v) ? v : 0; };
const curFreq = () => { const f = Number((dataHandler.dataToSend || {}).freq); return isFinite(f) ? f : null; };
const sendZ = z => api.sendPrivilegedCommand('Z' + z, true);
const tuneTo = mhz => api.sendPrivilegedCommand('T' + Math.round(Number(mhz) * 1000), true);
function antennas() {
    const cfg = (api && api.getServerConfig && api.getServerConfig()) || {};
    const a = cfg.antennas;
    if (!a || a.enabled === false) return [];
    const out = [];
    for (let i = 1; i <= 4; i++) { const e = a['ant' + i]; if (e && e.enabled) out.push({ z: i - 1, name: String(e.name || ('Antenna ' + i)).trim() || ('Antenna ' + i) }); }
    return out;
}
function bandRange() {
    const w = ((api && api.getServerConfig && api.getServerConfig()) || {}).webserver || {};
    let lo = Number(w.tuningLowerLimit), hi = Number(w.tuningUpperLimit);
    if (!isFinite(lo) || !isFinite(hi) || lo >= hi || lo < 40 || hi > 140) { lo = 87.5; hi = 108.0; }
    return { lo, hi, step: 0.1 };
}
function tunerName() { try { return require('../../server/server_config').serverConfig.identification.tunerName || 'FM-DX'; } catch (_) { return 'FM-DX'; } }

// ---------- Telegram (shared ~/.fmdx-telegram, like DX Watch) ----------
function telegramCreds() {
    for (const f of ['.fmdx-telegram', '.scanguard-telegram']) {
        try {
            const c = fs.readFileSync(path.join(process.env.HOME || '/home/konvlachos', f), 'utf8');
            const token = (c.match(/^TELEGRAM_BOT_TOKEN=(.*)$/m) || [])[1], chat = (c.match(/^TELEGRAM_CHAT_ID=(.*)$/m) || [])[1];
            if (token && chat) return { token: token.trim().replace(/^['"]|['"]$/g, ''), chat: chat.trim().replace(/^['"]|['"]$/g, '') };
        } catch (_) { /* next */ }
    }
    return null;
}
function sendTelegram(text) {
    const c = telegramCreds(); if (!c) return false;
    try {
        const body = JSON.stringify({ chat_id: c.chat, text });
        const req = https.request({ hostname: 'api.telegram.org', path: `/bot${c.token}/sendMessage`, method: 'POST', port: 443,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 10000 });
        req.on('error', () => {}); req.on('timeout', () => req.destroy()); req.end(body);
        return true;
    } catch (_) { return false; }
}

// ---------- per-day detail files ----------
const dayStr = ts => new Date(ts).toISOString().slice(0, 10);
function appendDayFile(ts, sweep) {
    try {
        fs.mkdirSync(DAYDIR, { recursive: true });
        const file = path.join(DAYDIR, dayStr(ts) + '.json');
        let day = { day: dayStr(ts), sweeps: [] };
        try { day = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* new day */ }
        day.sweeps.push(sweep);
        fs.writeFileSync(file + '.tmp', JSON.stringify(day)); fs.renameSync(file + '.tmp', file);
    } catch (_) { /* best effort */ }
}
function pruneDayFiles() {
    try {
        const cutoff = Date.now() - S().retentionDays * 86400000;
        for (const f of fs.readdirSync(DAYDIR)) {
            const m = f.match(/^(\d{4}-\d{2}-\d{2})\.json$/); if (!m) continue;
            if (new Date(m[1] + 'T23:59:59Z').getTime() < cutoff) fs.unlinkSync(path.join(DAYDIR, f));
        }
    } catch (_) { /* best effort */ }
}
function readFreqTimeline(key, maxDays) {
    const out = [];
    try {
        const files = fs.readdirSync(DAYDIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse().slice(0, maxDays || 7);
        for (const f of files) {
            let day; try { day = JSON.parse(fs.readFileSync(path.join(DAYDIR, f), 'utf8')); } catch (_) { continue; }
            for (const sw of (day.sweeps || [])) { const row = (sw.rows || []).find(r => freqKey(r.f) === key); if (row) out.push({ ts: sw.ts, sig: row.sig, ps: row.ps, rds: row.rds }); }
        }
    } catch (_) { /* best effort */ }
    return out.sort((a, b) => a.ts - b.ts).slice(-200);
}

// ---------- openings detection ----------
function baselineCount() {
    const a = state.recentCounts;
    if (a.length < 4) return null;
    const s = a.slice().sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)];                    // median of the rolling window
}
function alertOpening(ev, count, base) {
    const txt = `📡 ${tunerName()} — band opening: ${count} stations receivable (usually ~${base}). Started ${new Date(ev.start).toUTCString()}.`;
    logInfo(`${TITLE} OPENING: ${count} receivable (baseline ~${base})`);
    if (S().alertTelegram) sendTelegram(txt);
}
function detectOpening(ts, count) {
    const base = baselineCount();
    const open = base != null && count >= base + S().openingDelta;
    const cur = state.openings[0];
    if (open) {
        if (cur && !cur.end) { cur.peak = Math.max(cur.peak, count); cur.lastTs = ts; }
        else { const ev = { start: ts, lastTs: ts, peak: count, base }; state.openings.unshift(ev); if (state.openings.length > OPENING_CAP) state.openings.length = OPENING_CAP; alertOpening(ev, count, base); }
    } else if (cur && !cur.end) { cur.end = ts; }
    return open;
}
const openNow = () => { const c = state.openings[0]; return !!(c && !c.end && Date.now() - (c.lastTs || 0) < 2 * 3600000); };

// ---------- sweep ----------
let scan = { active: false, cancel: false, done: 0, total: 0, found: 0, current: null, startedAt: 0, reason: '' };
let running = false;

// Tune a channel, let it settle, sample briefly; returns the reading (or null on a quiet channel).
async function probe(f) {
    await tuneTo(f);
    await sleep(SCAN_SETTLE_MS);
    const sigs = []; let rds = 0, stereo = 0, n = 0, pi = '', ps = '', name = '', dist = '';
    const end = Date.now() + Math.max(300, S().depthMs);
    while (Date.now() < end) {
        const d = dataHandler.dataToSend || {};
        const s = Number(d.sig); if (isFinite(s)) sigs.push(s);
        const p = String(d.pi || '').replace(/\?/g, ''); if (p.length >= 4) { rds++; pi = p.toUpperCase(); }
        if (d.st === true || Number(d.st) === 1) stereo++;
        const psc = clean(d.ps); if (psc && !psc.includes('?')) ps = psc;
        const tx = d.txInfo || {}; if (clean(tx.tx)) name = clean(tx.tx); if (clean(tx.dist)) dist = clean(tx.dist);
        n++; await sleep(STEP_MS);
    }
    const avg = sigs.length ? sigs.reduce((a, b) => a + b, 0) / sigs.length : null;
    const sig = r1(avg), hasRds = n ? rds / n >= 0.3 : false;
    if (!((sig != null && sig >= S().scanThreshold) || hasRds)) return null;      // not receivable
    return { f, sig, sigTop: sigs.length ? r1(Math.max(...sigs)) : null, st: n ? stereo / n >= 0.5 : false, rds: hasRds, pi, ps, name, dist };
}

function recordSweep(rows, ant) {
    const ts = Date.now();
    state.totalSweeps = (state.totalSweeps || 0) + 1;
    for (const r of rows) {
        const k = freqKey(r.f);
        const e = state.freqs[k] || { f: r.f, seen: 0, firstTs: ts };
        e.seen++; e.lastTs = ts; e.lastSig = r.sig;
        if (r.sig != null) e.bestSig = Math.max(e.bestSig == null ? -999 : e.bestSig, r.sig);
        if (r.ps) e.lastPs = r.ps; if (r.name) e.name = r.name; if (r.dist) e.dist = r.dist; if (r.pi) e.pi = r.pi;
        state.freqs[k] = e;
    }
    state.lastSweep = { ts, ant, found: rows.length, rows };
    state.lastSweepTs = ts; state.lastSweepDay = dayStr(ts);
    appendDayFile(ts, state.lastSweep);
    detectOpening(ts, rows.length);
    state.recentCounts.push(rows.length); if (state.recentCounts.length > COUNT_WINDOW) state.recentCounts.shift();
    // cap the per-frequency table by most-recently-seen
    const keys = Object.keys(state.freqs);
    if (keys.length > FREQ_CAP) { keys.sort((a, b) => (state.freqs[a].lastTs || 0) - (state.freqs[b].lastTs || 0)); while (Object.keys(state.freqs).length > FREQ_CAP) delete state.freqs[keys.shift()]; }
    pruneDayFiles(); saveState();
}

// Run one full-band sweep. `allowListeners` is true for a manual admin sweep (it warns in the UI);
// a scheduled sweep passes false and aborts the moment a listener appears.
async function runSweep(reason, allowListeners) {
    if (running || scan.active) return { error: 'A sweep is already running.' };
    if (!hasCommandApi()) return { error: 'This FM-DX build has no plugin command API, so the band cannot be swept.' };
    if (S().passiveOnly) return { error: 'Reception History is in passive-only mode, so it will not move the tuner.' };
    const { lo, hi, step } = bandRange();
    const total = Math.round((hi - lo) / step) + 1;
    const ants = antennas();
    const sweepAnt = ants.some(a => a.z === S().sweepAntenna) ? S().sweepAntenna : currentAntZ();
    const originalFreq = curFreq(), originalAnt = currentAntZ();
    running = true;
    scan = { active: true, cancel: false, done: 0, total, found: 0, current: null, startedAt: Date.now(), reason: reason || '' };
    logInfo(`${TITLE} sweep (${reason}) ${lo.toFixed(1)}-${hi.toFixed(1)} MHz, ${total} channels, >= ${S().scanThreshold} dBf (${listeners()} listening)`);
    const rows = []; let aborted = '';
    (async () => {
        try {
            if (ants.length) await sendZ(sweepAnt);
            for (let i = 0; i < total; i++) {
                if (scan.cancel) { aborted = 'cancelled'; break; }
                if (!allowListeners && listeners() > 0) { aborted = 'a listener connected'; break; }
                const f = Math.round((lo + i * step) * 10) / 10;
                scan.current = f; scan.done = i;
                const row = await probe(f);
                if (row) { rows.push(row); scan.found++; }
            }
            if (!aborted) scan.done = total;
        } catch (e) { aborted = e.message; logWarn(`${TITLE} sweep error: ${e.message}`); }
        finally {
            try { if (ants.length) await sendZ(originalAnt); } catch (_) { /* best effort */ }
            try { if (originalFreq != null) await tuneTo(originalFreq); } catch (_) { /* best effort */ }
            if (!aborted) recordSweep(rows, sweepAnt);
            logInfo(`${TITLE} sweep ${aborted ? 'aborted (' + aborted + ')' : 'done'}: ${rows.length} receivable${aborted ? ' (not recorded)' : ''}`);
            scan.active = false; scan.current = null; running = false;
        }
    })();
    return { started: true, total, band: { lo, hi } };
}

// ---------- passive feed + scheduler ----------
let lastBusyTs = Date.now();     // last time someone was listening (startup counts, so we stay quiet a while)
function passiveTick() {
    try {
        if (listeners() > 0) lastBusyTs = Date.now();
        const d = dataHandler.dataToSend || {};
        const f = Number(d.freq); if (!isFinite(f)) return;
        const sig = Number(d.sig);
        const pi = String(d.pi || '').replace(/\?/g, '');
        const present = (isFinite(sig) && sig >= S().scanThreshold) || pi.length >= 4;
        if (!present) return;
        const k = freqKey(f);
        const e = state.freqs[k] || { f, seen: 0, firstTs: Date.now() };
        e.lastTs = Date.now(); if (isFinite(sig)) { e.lastSig = r1(sig); e.bestSig = Math.max(e.bestSig == null ? -999 : e.bestSig, r1(sig)); }
        const ps = clean(d.ps); if (ps && !ps.includes('?')) e.lastPs = ps;
        const tx = d.txInfo || {}; if (clean(tx.tx)) e.name = clean(tx.tx); if (clean(tx.dist)) e.dist = clean(tx.dist); if (pi.length >= 4) e.pi = pi.toUpperCase();
        state.freqs[k] = e;
    } catch (_) { /* never break */ }
}

function nextDueTs() {
    const sch = S().schedule; if (sch === 'off') return null;
    if (sch === 'nightly') { const d = new Date(); d.setHours(3, 0, 0, 0); if (d.getTime() <= Date.now()) d.setTime(d.getTime() + 86400000); return d.getTime(); }
    return (state.lastSweepTs || 0) + SCHEDULES[sch] * 60000;
}
function scheduleTick() {
    try {
        if (S().schedule === 'off' || S().passiveOnly || !hasCommandApi() || running || scan.active) return;
        if (listeners() > 0) return;
        if (Date.now() - lastBusyTs < S().quietMinutes * 60000) return;
        if (S().schedule === 'nightly') {
            const h = new Date().getHours();
            if (h === 3 && state.lastSweepDay !== dayStr(Date.now())) runSweep('scheduled nightly', false);
            return;
        }
        if (Date.now() >= (state.lastSweepTs || 0) + SCHEDULES[S().schedule] * 60000) runSweep('scheduled', false);
    } catch (e) { logWarn(`${TITLE} schedule error: ${e.message}`); }
}

// ---------- views ----------
function nowView() {
    const sw = state.lastSweep;
    const stations = sw ? sw.rows.slice().sort((a, b) => (b.sig == null ? -999 : b.sig) - (a.sig == null ? -999 : a.sig))
        .map(r => ({ f: r.f, sig: r.sig, name: r.name || '', ps: r.ps || '', pi: r.pi || '', dist: r.dist || '', rds: !!r.rds })) : [];
    const c = state.openings[0];
    return { ts: sw ? sw.ts : 0, count: sw ? sw.found : 0, open: openNow(), openingSince: openNow() ? c.start : null, stations };
}
function summaryView() {
    const total = state.totalSweeps || 0;
    return Object.keys(state.freqs).map(k => { const e = state.freqs[k]; return {
        freq: e.f, seen: e.seen || 0, pct: total ? Math.round((e.seen || 0) / total * 100) : null,
        bestSig: e.bestSig == null ? null : r1(e.bestSig), lastSig: e.lastSig == null ? null : r1(e.lastSig),
        name: e.name || '', ps: e.lastPs || '', pi: e.pi || '', dist: e.dist || '', lastTs: e.lastTs || 0, firstTs: e.firstTs || 0 };
    }).sort((a, b) => (b.pct || 0) - (a.pct || 0) || (b.bestSig || -999) - (a.bestSig || -999));
}

// ---------- endpoints ----------
function admin(req, res, next) { if (req.session && req.session.isAdminAuthenticated) return next(); res.status(403).json({ error: 'admin login required' }); }

router.get('/receptionhistory/now', (req, res) => {
    if (!S().publicPanel) return res.status(404).json({ error: 'not public' });
    res.set('Cache-Control', 'no-store').json(nowView());
});
router.get('/receptionhistory/history', (req, res) => {
    if (!S().publicPanel) return res.status(404).json({ error: 'not public' });
    const k = freqKey(Number(req.query.freq));
    if (!k) return res.status(400).json({ error: 'freq required' });
    res.set('Cache-Control', 'no-store').json({ freq: Number(k), stats: state.freqs[k] || null, totalSweeps: state.totalSweeps || 0, timeline: readFreqTimeline(k, 7) });
});
router.get('/receptionhistory/admin', admin, (req, res) => {
    res.json({
        settings: S(), schedules: Object.keys(SCHEDULES), hasCommandApi: hasCommandApi(), antennas: antennas(),
        band: bandRange(), listeners: listeners(), running, scan, telegramAvailable: !!telegramCreds(),
        status: { lastSweepTs: state.lastSweepTs || 0, nextDueTs: nextDueTs(), totalSweeps: state.totalSweeps || 0,
            quietForMs: Date.now() - lastBusyTs, openNow: openNow() },
        now: nowView(), openings: state.openings.slice(0, 30), summary: summaryView().slice(0, 200)
    });
});
router.get('/receptionhistory/scan/status', admin, (req, res) => res.set('Cache-Control', 'no-store').json(scan));

router.post('/receptionhistory/scan', admin, async (req, res) => {
    const r = await runSweep('manual', true);
    if (r.error) return res.status(409).json(r);
    res.json(r);
});
router.post('/receptionhistory/scan/cancel', admin, (req, res) => { if (scan.active) scan.cancel = true; res.json({ ok: true }); });

router.post('/receptionhistory/settings', admin, (req, res) => {
    const q = req.query, s = state.settings;
    if (q.schedule !== undefined && q.schedule in SCHEDULES) s.schedule = q.schedule;
    if (q.scanThreshold !== undefined) s.scanThreshold = clampNum(q.scanThreshold, 0, 80, s.scanThreshold);
    if (q.depthMs !== undefined) s.depthMs = clampNum(q.depthMs, 300, 5000, s.depthMs);
    if (q.retentionDays !== undefined) s.retentionDays = clampNum(q.retentionDays, 1, 365, s.retentionDays);
    if (q.sweepAntenna !== undefined) s.sweepAntenna = clampNum(q.sweepAntenna, 0, 3, s.sweepAntenna);
    if (q.quietMinutes !== undefined) s.quietMinutes = clampNum(q.quietMinutes, 0, 120, s.quietMinutes);
    if (q.openingDelta !== undefined) s.openingDelta = clampNum(q.openingDelta, 1, 100, s.openingDelta);
    if (q.passiveOnly !== undefined) s.passiveOnly = q.passiveOnly === 'true';
    if (q.publicPanel !== undefined) s.publicPanel = q.publicPanel === 'true';
    if (q.alertTelegram !== undefined) s.alertTelegram = q.alertTelegram === 'true';
    clampSettings(); saveState();
    res.json({ settings: S(), nextDueTs: nextDueTs() });
});
router.post('/receptionhistory/clear', admin, (req, res) => {
    if (req.query.freq !== undefined) { const k = freqKey(Number(req.query.freq)); const had = !!state.freqs[k]; delete state.freqs[k]; saveState(); return res.json({ cleared: had ? 1 : 0 }); }
    const n = Object.keys(state.freqs).length;
    state.freqs = {}; state.openings = []; state.lastSweep = null; state.recentCounts = []; state.totalSweeps = 0; state.lastSweepTs = 0; saveState();
    try { for (const f of fs.readdirSync(DAYDIR)) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) fs.unlinkSync(path.join(DAYDIR, f)); } catch (_) { /* best effort */ }
    res.json({ cleared: n });
});

const passiveTimer = setInterval(() => { try { passiveTick(); } catch (_) {} }, 2000); if (passiveTimer.unref) passiveTimer.unref();
const schedTimer = setInterval(() => scheduleTick(), 60000); if (schedTimer.unref) schedTimer.unref();
const saveTimer = setInterval(() => saveState(), 300000); if (saveTimer.unref) saveTimer.unref();
process.on('exit', () => { try { saveState(); } catch (_) {} });

logInfo(`${TITLE} active — passive history on${hasCommandApi() ? (S().passiveOnly ? '; sweeps off (passive-only)' : '; sweeps ' + (S().schedule === 'off' ? 'on demand' : 'every ' + S().schedule + (S().schedule === 'nightly' ? '' : ' min'))) : '; no command API, so no sweeps'}.`);

module.exports = { _test: { probe, recordSweep, detectOpening, baselineCount, runSweep, nowView, summaryView, bandRange,
    listeners, antennas, hasCommandApi, nextDueTs, clampSettings, passiveTick, getState: () => state, setState: d => { state = d; }, _scan: () => scan } };
