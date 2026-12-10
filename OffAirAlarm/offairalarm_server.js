// Off-Air / Signal Alarm (server part): watches THIS receiver and alerts when reception fails,
// and again when it recovers. Read-only — it never commands the tuner.
//
// Two checks (each on/off):
//   1. Signal drop-out — a station that WAS coming in on the tuned frequency falls below
//      `minSignal` dBf for `graceSeconds`. The grace timer resets on any retune, so tuning
//      to a dead frequency on purpose does not raise a false alarm.
//   2. Tuner frozen — the live data (sigRaw, which jitters every sample on a healthy tuner)
//      stops changing for `frozenSeconds` → the USB/tuner/feed has died.
//
// Alerts go to Telegram and/or Discord (reuses the shared ~/.fmdx-telegram), with a per-alarm
// cooldown, plus a "recovered" message when it clears.
//
// Data: plugins_configs/offairalarm.json
// Admin: GET /offairalarm/admin , POST /offairalarm/settings , POST /offairalarm/test
//
// Off-Air Alarm by konvlachos.
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const router = require('../../server/endpoints');
const dataHandler = require('../../server/datahandler');
const { logInfo, logWarn } = require('../../server/console');

const TITLE = '[Off-Air Alarm]';
const DATA = path.join(__dirname, '../../plugins_configs/offairalarm.json');
const EVENT_CAP = 100;
const POLL_MS = 2000;

const DEFAULTS = {
    enabled: true,
    watchSignal: true, minSignal: 10, graceSeconds: 120, recoverSeconds: 20,
    watchFrozen: true, frozenSeconds: 60,
    cooldownMinutes: 30,
    discordWebhook: '', telegram: { token: '', chat: '' }
};
let db = { settings: { ...DEFAULTS }, events: [] };
try { const j = JSON.parse(fs.readFileSync(DATA, 'utf8')); db = { ...db, ...j, settings: { ...DEFAULTS, ...(j.settings || {}) } }; } catch (_) { /* first run */ }
clampSettings();
const S = () => db.settings;

function clampNum(v, lo, hi, d) { const n = Number(v); return isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; }
function clampSettings() {
    const s = db.settings;
    s.enabled = s.enabled !== false;
    s.watchSignal = s.watchSignal !== false;
    s.watchFrozen = s.watchFrozen !== false;
    s.minSignal = clampNum(s.minSignal, -10, 80, 10);
    s.graceSeconds = clampNum(s.graceSeconds, 5, 3600, 120);
    s.recoverSeconds = clampNum(s.recoverSeconds, 0, 600, 20);
    s.frozenSeconds = clampNum(s.frozenSeconds, 5, 3600, 60);
    s.cooldownMinutes = clampNum(s.cooldownMinutes, 0, 1440, 30);
    if (!s.telegram || typeof s.telegram !== 'object') s.telegram = { token: '', chat: '' };
}
let dirty = false;
function save() { try { fs.mkdirSync(path.dirname(DATA), { recursive: true }); fs.writeFileSync(DATA + '.tmp', JSON.stringify(db)); fs.renameSync(DATA + '.tmp', DATA); dirty = false; } catch (e) { logWarn(`${TITLE} save failed: ${e.message}`); } }

function tunerName() { try { return require('../../server/server_config').serverConfig.identification.tunerName || 'FM-DX'; } catch (_) { return 'FM-DX'; } }

// ---------- channels (same pattern as DX Watch) ----------
function telegramCreds() {
    if (db.settings.telegram && db.settings.telegram.token && db.settings.telegram.chat) return { token: db.settings.telegram.token, chat: db.settings.telegram.chat };
    for (const f of ['.fmdx-telegram', '.scanguard-telegram']) {
        try {
            const c = fs.readFileSync(path.join(process.env.HOME || '/home/konvlachos', f), 'utf8');
            const token = (c.match(/^TELEGRAM_BOT_TOKEN=(.*)$/m) || [])[1], chat = (c.match(/^TELEGRAM_CHAT_ID=(.*)$/m) || [])[1];
            if (token && chat) return { token: token.trim().replace(/^['"]|['"]$/g, ''), chat: chat.trim().replace(/^['"]|['"]$/g, '') };
        } catch (_) { /* next */ }
    }
    return null;
}
function postJson(urlStr, body) {
    try {
        const u = new URL(urlStr); const data = JSON.stringify(body);
        const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST', port: u.port || 443,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 10000 });
        req.on('error', () => {}); req.on('timeout', () => req.destroy()); req.end(data);
    } catch (_) { /* bad URL */ }
}
function sendDiscord(text) { if (db.settings.discordWebhook) postJson(db.settings.discordWebhook, { content: text, allowed_mentions: { parse: [] } }); }
function sendTelegram(text) { const c = telegramCreds(); if (c) postJson(`https://api.telegram.org/bot${c.token}/sendMessage`, { chat_id: c.chat, text }); }
function notify(text) { sendDiscord(text); sendTelegram(text); }

// ---------- alarm state ----------
let lastFreq = null;            // freq fingerprint, to reset signal tracking on retune
let goodSince = null;           // since when signal has been >= minSignal
let lowSince = null;            // since when signal has been < minSignal (after being good)
let wasGood = false;            // did the current frequency ever receive a usable signal
let signalAlarm = false;
let lastSigRaw = null, sigRawSince = 0, frozenAlarm = false, haveData = false;
const lastAlert = new Map();    // cooldown key -> ts

function logEvent(type, state, freq, sig, msg) {
    db.events.unshift({ ts: Date.now(), type, state, freq: isFinite(freq) ? Number(freq) : null, sig: isFinite(sig) ? Math.round(sig * 10) / 10 : null, msg });
    if (db.events.length > EVENT_CAP) db.events.length = EVENT_CAP;
    dirty = true;
}
function cooled(key, now) {
    const prev = lastAlert.get(key);
    if (prev != null && now - prev < S().cooldownMinutes * 60000) return true;
    lastAlert.set(key, now);
    if (lastAlert.size > 50) { const old = [...lastAlert.entries()].sort((a, b) => a[1] - b[1]); while (lastAlert.size > 50) lastAlert.delete(old.shift()[0]); }
    return false;
}
function fire(type, freq, sig, now) {
    const f = isFinite(freq) ? Number(freq).toFixed(1) : '?';
    const key = type === 'signal' ? 'signal|' + f : 'frozen';
    const msg = type === 'signal'
        ? `🔴 ${tunerName()} — OFF AIR: signal lost on ${f} MHz (${isFinite(sig) ? Math.round(sig * 10) / 10 + ' dBf' : 'no signal'}, below ${S().minSignal}).`
        : `🔴 ${tunerName()} — tuner not responding: no data update for ${S().frozenSeconds}s (USB / tuner / feed?).`;
    logEvent(type, 'alarm', freq, sig, msg);
    logWarn(`${TITLE} ${msg}`);
    if (!cooled(key, now)) notify(msg);
}
function recover(type, freq, sig) {
    const f = isFinite(freq) ? Number(freq).toFixed(1) : '?';
    const msg = type === 'signal'
        ? `🟢 ${tunerName()} — back on air: ${f} MHz signal recovered (${isFinite(sig) ? Math.round(sig * 10) / 10 + ' dBf' : ''}).`
        : `🟢 ${tunerName()} — tuner responding again (${f} MHz${isFinite(sig) ? ', ' + Math.round(sig * 10) / 10 + ' dBf' : ''}).`;
    logEvent(type, 'recovered', freq, sig, msg);
    logInfo(`${TITLE} ${msg}`);
    notify(msg);
}

// one poll. `now` is injectable for tests.
function sample(now = Date.now()) {
    if (!S().enabled) return;
    const d = dataHandler.dataToSend || {};
    const freq = Number(d.freq);
    if (!isFinite(freq)) return;             // no data yet
    haveData = true;
    const sig = Number(d.sig);
    const fKey = freq.toFixed(3);
    if (lastFreq !== fKey) {                 // retune: reset signal tracking (not an off-air event)
        lastFreq = fKey; wasGood = false; goodSince = null; lowSince = null;
        if (signalAlarm) signalAlarm = false;
    }
    // ---- 1. signal drop-out ----
    if (S().watchSignal) {
        if (isFinite(sig) && sig >= S().minSignal) {
            wasGood = true; lowSince = null;
            if (goodSince === null) goodSince = now;
            if (signalAlarm && now - goodSince >= S().recoverSeconds * 1000) { recover('signal', freq, sig); signalAlarm = false; }
        } else {
            goodSince = null;
            if (wasGood) {
                if (lowSince === null) lowSince = now;
                else if (!signalAlarm && now - lowSince >= S().graceSeconds * 1000) { signalAlarm = true; fire('signal', freq, sig, now); }
            }
        }
    } else if (signalAlarm) signalAlarm = false;
    // ---- 2. tuner frozen ----
    if (S().watchFrozen) {
        const fp = String(d.sigRaw != null ? d.sigRaw : d.sig);
        if (fp !== lastSigRaw) {
            lastSigRaw = fp; sigRawSince = now;
            if (frozenAlarm) { recover('frozen', freq, sig); frozenAlarm = false; }
        } else if (lastSigRaw !== null && !frozenAlarm && now - sigRawSince >= S().frozenSeconds * 1000) { frozenAlarm = true; fire('frozen', freq, sig, now); }
    } else if (frozenAlarm) frozenAlarm = false;
}

// ---------- endpoints ----------
function admin(req, res, next) { if (req.session && req.session.isAdminAuthenticated) return next(); res.status(403).json({ error: 'admin login required' }); }
const maskUrl = u => (!u ? '' : (u.length > 24 ? u.slice(0, 20) + '…' + u.slice(-6) : '…'));

router.get('/offairalarm/admin', admin, (req, res) => res.json({
    settings: { ...db.settings, discordWebhook: maskUrl(db.settings.discordWebhook), discordSet: !!db.settings.discordWebhook, telegram: { set: !!(db.settings.telegram && db.settings.telegram.token) } },
    telegramAvailable: !!telegramCreds(),
    state: { haveData, signalAlarm, frozenAlarm, freq: lastFreq ? Number(lastFreq) : null, sig: (() => { const s = Number((dataHandler.dataToSend || {}).sig); return isFinite(s) ? Math.round(s * 10) / 10 : null; })() },
    events: db.events.slice(0, 50)
}));
router.post('/offairalarm/settings', admin, (req, res) => {
    const q = req.query, s = db.settings;
    if (q.enabled !== undefined) s.enabled = q.enabled === 'true';
    if (q.watchSignal !== undefined) s.watchSignal = q.watchSignal === 'true';
    if (q.watchFrozen !== undefined) s.watchFrozen = q.watchFrozen === 'true';
    if (q.minSignal !== undefined) s.minSignal = clampNum(q.minSignal, -10, 80, s.minSignal);
    if (q.graceSeconds !== undefined) s.graceSeconds = clampNum(q.graceSeconds, 5, 3600, s.graceSeconds);
    if (q.recoverSeconds !== undefined) s.recoverSeconds = clampNum(q.recoverSeconds, 0, 600, s.recoverSeconds);
    if (q.frozenSeconds !== undefined) s.frozenSeconds = clampNum(q.frozenSeconds, 5, 3600, s.frozenSeconds);
    if (q.cooldownMinutes !== undefined) s.cooldownMinutes = clampNum(q.cooldownMinutes, 0, 1440, s.cooldownMinutes);
    if (q.discordWebhook !== undefined) s.discordWebhook = String(q.discordWebhook).trim();
    if (q.telegramToken !== undefined) s.telegram.token = String(q.telegramToken).trim();
    if (q.telegramChat !== undefined) s.telegram.chat = String(q.telegramChat).trim();
    clampSettings(); save();
    res.json({ ok: true });
});
router.post('/offairalarm/test', admin, (req, res) => {
    const text = `🔔 ${tunerName()} — Off-Air Alarm test. If you can read this, your alert channel works.`;
    notify(text);
    res.json({ sentDiscord: !!db.settings.discordWebhook, sentTelegram: !!telegramCreds() });
});

const timer = setInterval(() => { try { sample(); } catch (e) { logWarn(`${TITLE} tick error: ${e.message}`); } }, POLL_MS); if (timer.unref) timer.unref();
const saveTimer = setInterval(() => { if (dirty) save(); }, 30000); if (saveTimer.unref) saveTimer.unref();
process.on('exit', () => { try { if (dirty) save(); } catch (_) {} });
logInfo(`${TITLE} active — ${S().enabled ? 'watching' : 'disabled'} (signal ${S().watchSignal ? '<' + S().minSignal + ' dBf/' + S().graceSeconds + 's' : 'off'}, frozen ${S().watchFrozen ? S().frozenSeconds + 's' : 'off'}).`);

module.exports = { _test: { sample, fire, recover, telegramCreds, clampSettings, _db: () => db,
    _reset: () => { lastFreq = null; goodSince = null; lowSince = null; wasGood = false; signalAlarm = false; lastSigRaw = null; sigRawSince = 0; frozenAlarm = false; haveData = false; lastAlert.clear(); db.events = []; },
    _state: () => ({ signalAlarm, frozenAlarm, wasGood, haveData }) } };
