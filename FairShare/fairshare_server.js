// Fair Tuner Sharing (server part): when several listeners are connected, the listener
// who tunes "has" the tuner for a short turn; tune commands from the others wait until
// that turn is over, and they see a friendly message with a countdown.
//
// Needs the small "plugin command filter" hook in server/index.js (install.js adds it).
// Settings: plugins_configs/fairshare.json
// Public endpoint: GET /fairshare/status   Admin: GET /fairshare/admin, POST /fairshare/settings
const fs = require('fs');
const path = require('path');
const router = require('../../server/endpoints');
const storage = require('../../server/storage');
const { logInfo } = require('../../server/console');

const CONF = path.join(__dirname, '../../plugins_configs/fairshare.json');
const DEFAULTS = { enabled: true, turnSeconds: 120, maxTurnMinutes: 10, minListeners: 2,
    logTunes: true, watch: ['87.9', '96.9', '104.3', '98.9', '102.3', '106.8'] };
let conf = { ...DEFAULTS };
try { conf = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONF, 'utf8')) }; } catch (_) { saveConf(); }
function saveConf() { try { fs.mkdirSync(path.dirname(CONF), { recursive: true }); fs.writeFileSync(CONF, JSON.stringify(conf, null, 2)); } catch (_) { /* ignore */ } }

// ---- Tune log: observe-only record of every tune command with the visitor's address + session,
// so an admin can see WHO keeps tuning the receiver to given frequencies (e.g. ERT/ERA daily).
// Kept in its own file so the settings file stays small. Never affects whether a tune is allowed.
const TUNELOG = path.join(__dirname, '../../plugins_configs/fairshare-tunelog.json');
const TUNE_CAP = 4000, TUNE_SAVE_MS = 20000, TUNE_DEDUPE_MS = 3000;
let tuneLog = [];
try { const j = JSON.parse(fs.readFileSync(TUNELOG, 'utf8')); if (Array.isArray(j.tunes)) tuneLog = j.tunes.slice(-TUNE_CAP); } catch (_) { /* first run */ }
const mhzStr = v => { const n = Number(v); return isFinite(n) && n > 0 ? (Math.round(n * 10) / 10).toFixed(1) : null; };
function normWatch() { const out = []; for (const x of (Array.isArray(conf.watch) ? conf.watch : [])) { const m = mhzStr(x); if (m && !out.includes(m)) out.push(m); } conf.watch = out.sort((a, b) => a - b); }
normWatch();
const isWatched = m => conf.watch.includes((Math.round(m * 10) / 10).toFixed(1));
let tuneDirty = false;
function saveTuneLog() { try { fs.mkdirSync(path.dirname(TUNELOG), { recursive: true }); fs.writeFileSync(TUNELOG + '.tmp', JSON.stringify({ tunes: tuneLog })); fs.renameSync(TUNELOG + '.tmp', TUNELOG); tuneDirty = false; } catch (_) { /* ignore */ } }
const tuneSeen = {};   // dedupe key (session or ip) -> { m, t }  collapses a scanning burst to one entry
function recordTune(req, kHz) {
    const m = Math.round(kHz / 100) / 10;                 // kHz -> MHz, one decimal (96900 -> 96.9)
    if (!isFinite(m) || m < 50 || m > 110) return;        // FM band sanity
    const ip = visitorIp(req);
    const sid = (req && req.sessionID) ? String(req.sessionID) : '';
    const now = Date.now();
    const key = sid || ip || '?';
    const prev = tuneSeen[key];
    if (prev && prev.m === m && (now - prev.t) < TUNE_DEDUPE_MS) { prev.t = now; return; }
    tuneSeen[key] = { m, t: now };
    tuneLog.push({ t: now, ip, sid: sid ? sid.slice(0, 8) : '', m });
    if (tuneLog.length > TUNE_CAP) tuneLog.splice(0, tuneLog.length - TUNE_CAP);
    tuneDirty = true;
}
const tuneTimer = setInterval(() => { try { const cut = Date.now() - 60000; for (const k of Object.keys(tuneSeen)) if (tuneSeen[k].t < cut) delete tuneSeen[k]; if (tuneDirty) saveTuneLog(); } catch (_) { } }, TUNE_SAVE_MS);
if (tuneTimer.unref) tuneTimer.unref();

let holder = null;                 // { id, ws, since, last }  id = browser session (cookie); ws = its live socket
const waiting = new Map();         // session id -> last time a tune was held back
const stats = { since: Date.now(), turns: 0, heldBack: 0 };

const clean = ip => String(ip || '').trim().replace(/^::ffff:/, '');
const isLocal = ip => !ip || ip === '127.0.0.1' || ip === '::1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
// Visitor address: right-most public address in X-Forwarded-For (our proxies are local). Used ONLY for the
// "own network / admin can always tune" exemption - never to tell listeners apart: IP is a bad identity
// (NAT, mobile and Cloudflare/CGNAT give many listeners one address, and one listener a changing address).
function visitorIp(req) {
    const chain = [...String(req.headers['x-forwarded-for'] || '').split(',').map(clean).filter(Boolean), clean(req.socket && req.socket.remoteAddress)].filter(Boolean);
    for (let i = chain.length - 1; i >= 0; i--) if (!isLocal(chain[i])) return chain[i];
    return chain[chain.length - 1] || '';
}
// A listener = one browser session. Its id is stable per cookie and is the SAME on the tune socket
// (request.sessionID, FM-DX runs the session middleware on the ws upgrade) and on the /fairshare/status
// poll (req.sessionID). Only if a session id is somehow missing do we fall back to the address.
const clientId = req => (req && req.sessionID) ? 's:' + req.sessionID : 'ip:' + visitorIp(req);
const listeners = () => (storage.connectedUsers || []).filter(u => clean(u.ip) !== '127.0.0.1' && clean(u.ip) !== '::1');
const holderConnected = () => !!holder && (!holder.ws || listeners().some(u => u.instance === holder.ws));

function turnLeft(now) {
    if (!holder) return 0;
    const byIdle = holder.last + conf.turnSeconds * 1000 - now;
    const byMax = holder.since + conf.maxTurnMinutes * 60000 - now;
    return Math.max(0, Math.min(byIdle, byMax));
}

function filter({ ws, request, command, isAdmin }) {
    if (conf.logTunes && typeof command === 'string' && /^T\d{3,6}$/.test(command)) { try { recordTune(request, parseInt(command.slice(1), 10)); } catch (_) { /* never let logging break tuning */ } }
    if (!conf.enabled || !/^[TZ]/.test(command)) return true;
    const ip = visitorIp(request);
    if (isAdmin || isLocal(ip)) return true;                      // admin and own network: always
    const id = clientId(request);
    const now = Date.now();
    if (holder && !holderConnected()) holder = null;              // holder left
    if (listeners().length < conf.minListeners) {                // too few listeners: no sharing yet
        holder = { id, ws, since: holder && holder.id === id ? holder.since : now, last: now };
        return true;
    }
    if (!holder || holder.id === id || turnLeft(now) === 0) {
        if (!holder || holder.id !== id) { holder = { id, ws, since: now, last: now }; stats.turns++; }
        else { holder.last = now; holder.ws = ws; }               // same session keeps its turn (track its live socket)
        waiting.delete(id);
        return true;
    }
    waiting.set(id, now);
    stats.heldBack++;
    return false;                                                 // someone else's turn
}

global.fmdxCommandFilters = global.fmdxCommandFilters || [];
global.fmdxCommandFilters.push(filter);

router.get('/fairshare/status', (req, res) => {
    const id = clientId(req), now = Date.now();
    const exempt = (req.session && req.session.isAdminAuthenticated) || isLocal(visitorIp(req));  // admin / own network: never waiting
    if (holder && !holderConnected()) holder = null;
    const n = listeners().length;
    const active = !exempt && conf.enabled && n >= conf.minListeners && !!holder && turnLeft(now) > 0;
    let you = 'free';
    if (active && holder.id === id) you = [...waiting.entries()].some(([w, t]) => w !== id && now - t < 60000) ? 'holder-waited' : 'holder';
    else if (active) you = 'wait';
    res.set('Cache-Control', 'no-store').json({ enabled: conf.enabled, you, secondsLeft: active ? Math.ceil(turnLeft(now) / 1000) : 0 });
});

function admin(req, res, next) {
    if (req.session && req.session.isAdminAuthenticated) return next();
    res.status(403).json({ error: 'admin login required' });
}

// The one line Fair Tuner Sharing needs in server/index.js (missing when the plugin was copied by hand)
const INDEX_JS = path.join(__dirname, '../../server/index.js');
const fairHook = require('./hook');
const hookInstalled = () => { try { return fairHook.status(INDEX_JS) === 'ok'; } catch (_) { return false; } };
let hookAddedNow = false;   // added by the button: works after the next restart
// Changes to FM-DX itself only from this server's own page (no forged requests from other sites)
function ownPage(req) {
    try { return [req.headers['x-forwarded-host'], req.headers.host].filter(Boolean).map(h => String(h).split(',')[0].trim().toLowerCase()).includes(new URL(req.headers.origin || req.headers.referer).host.toLowerCase()); } catch (_) { return false; }
}

router.get('/fairshare/admin', admin, (req, res) => res.json({ settings: conf, stats, hookInstalled: hookInstalled(), hookAddedNow, listeners: listeners().length,
    turnNow: holder && turnLeft(Date.now()) > 0 ? { secondsLeft: Math.ceil(turnLeft(Date.now()) / 1000) } : null }));
router.post('/fairshare/settings', admin, (req, res) => {
    const q = req.query;
    if (q.enabled !== undefined) conf.enabled = q.enabled === 'true';
    if (q.turnSeconds !== undefined) conf.turnSeconds = Math.min(1800, Math.max(30, Number(q.turnSeconds) || DEFAULTS.turnSeconds));
    if (q.maxTurnMinutes !== undefined) conf.maxTurnMinutes = Math.min(120, Math.max(2, Number(q.maxTurnMinutes) || DEFAULTS.maxTurnMinutes));
    if (q.minListeners !== undefined) conf.minListeners = Math.min(1000, Math.max(2, Number(q.minListeners) || DEFAULTS.minListeners));
    if (q.logTunes !== undefined) conf.logTunes = q.logTunes === 'true';
    if (q.watch !== undefined) conf.watch = [...new Set(String(q.watch).split(',').map(mhzStr).filter(Boolean))];
    normWatch(); saveConf();
    res.json({ settings: conf });
});

// Tune log for the admin: who has been tuning, and a summary of who tunes the watched frequencies.
router.get('/fairshare/tunelog', admin, (req, res) => {
    const recent = tuneLog.slice(-250).reverse().map(e => ({ t: e.t, ip: e.ip, sid: e.sid, m: e.m, w: isWatched(e.m) }));
    const byIp = {};
    for (const e of tuneLog) {
        if (!isWatched(e.m) || isLocal(e.ip)) continue;
        const g = byIp[e.ip] || (byIp[e.ip] = { ip: e.ip, count: 0, last: 0, freqs: {}, sids: {} });
        g.count++; if (e.t > g.last) g.last = e.t; g.freqs[(Math.round(e.m * 10) / 10).toFixed(1)] = 1; if (e.sid) g.sids[e.sid] = 1;
    }
    const watchers = Object.values(byIp)
        .map(g => ({ ip: g.ip, count: g.count, last: g.last, freqs: Object.keys(g.freqs).sort((a, b) => a - b), sessions: Object.keys(g.sids).length }))
        .sort((a, b) => b.count - a.count).slice(0, 50);
    res.set('Cache-Control', 'no-store').json({ logTunes: conf.logTunes, watch: conf.watch, total: tuneLog.length, recent, watchers });
});
router.post('/fairshare/tunelog/clear', admin, (req, res) => { tuneLog = []; for (const k of Object.keys(tuneSeen)) delete tuneSeen[k]; saveTuneLog(); res.json({ ok: true }); });

// "Fix it now" in the Setup tab: adds the line to server/index.js (same as install.js)
router.post('/fairshare/installhook', admin, (req, res) => {
    if (!ownPage(req)) return res.status(403).json({ error: 'This must come from the server\'s own Setup page.' });
    let r;
    try { r = fairHook.install(INDEX_JS); } catch (e) { return res.status(500).json({ error: 'Could not change server/index.js: ' + e.message }); }
    if (r === 'unknown') return res.status(409).json({ error: 'server/index.js looks different (Fair Tuner Sharing is made for FM-DX 1.4.x), so it was not changed.' });
    hookAddedNow = true;
    logInfo(`[Fair Tuner Sharing] tuner line ${r} in server/index.js from the Setup page; restart FM-DX to start sharing`);
    res.json({ ok: true });
});

logInfo(`[Fair Tuner Sharing] active: ${conf.enabled ? 'on' : 'off'}, turn ${conf.turnSeconds} s (max ${conf.maxTurnMinutes} min) when ${conf.minListeners}+ listeners${hookInstalled() ? '' : ' - WARNING: the tuner line is missing in server/index.js: press "Fix it now" in Setup → Fair Tuner Sharing (or run install.js), then restart'}`);
module.exports = { _test: { filter, setConf: c => { conf = { ...conf, ...c }; normWatch(); }, reset: () => { holder = null; waiting.clear(); tuneLog.length = 0; }, recordTune, isWatched, visitorIp, tuneLog: () => tuneLog } };
