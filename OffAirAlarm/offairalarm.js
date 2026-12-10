// Shared by the konvlachos plugins: adds a tab to the FM-DX Setup page (/setup),
// just before "User management", and shows it like the Setup page's own tabs.
// Usage: fmdxSetupTab({ id, title, icon, onShow(box) }) -> box element or null
window.fmdxSetupTab = window.fmdxSetupTab || function ({ id, title, icon, onShow }) {
    const nav = document.querySelector('ul.nav[role="tablist"]');
    if (!nav || !document.getElementById('plugins-tab') || document.getElementById(id)) return null;
    const before = nav.querySelector('li[data-panel="users"]');
    const li = document.createElement('li');
    li.setAttribute('role', 'tab');
    li.setAttribute('data-panel', id);
    li.setAttribute('tabindex', '0');
    li.innerHTML = `<a href="#" role="tab" tabindex="-1" aria-controls="${id}"><i class="fa-solid fa-fw ${icon}"></i> ${title}</a>`;
    nav.insertBefore(li, before || null);
    const tab = document.createElement('div');
    tab.className = 'panel-full m-0 tab-content no-bg';
    tab.id = id;
    tab.setAttribute('role', 'tabpanel');
    tab.style.display = 'none';
    tab.innerHTML = `<h2>${title}</h2><div class="panel-100 p-bottom-20"><div class="kv-box"></div></div>`;
    document.getElementById('plugins-tab').parentNode.appendChild(tab);
    const box = tab.querySelector('.kv-box');
    let filled = false;
    const show = () => {
        filled = true;
        nav.querySelectorAll('li').forEach(x => { x.classList.remove('active'); x.setAttribute('aria-selected', 'false'); });
        li.classList.add('active'); li.setAttribute('aria-selected', 'true');
        history.replaceState(null, '', '#' + id);
        document.querySelectorAll('.tab-content').forEach(x => { x.style.display = 'none'; });
        tab.style.display = 'block';            // the Setup stylesheet hides tabs by default
        onShow(box);
    };
    li.addEventListener('click', e => { e.preventDefault(); show(); });
    li.addEventListener('keydown', e => { if (e.key === 'Enter') show(); });
    window.addEventListener('hashchange', () => { if (location.hash === '#' + id) show(); });
    // Direct link (/setup#id): the Setup page shows its own first tab while it starts, which
    // can take a while with many plugins, so keep selecting ours until the page has settled.
    if (location.hash === '#' + id) {
        let n = 0;
        // (the Setup page may make our tab visible itself without filling it, so fill it once in any case)
        const t = setInterval(() => { if (!tab.offsetParent || !filled) show(); else if (++n > 6) clearInterval(t); }, 300);
        setTimeout(() => clearInterval(t), 20000);
        window.addEventListener('load', () => setTimeout(() => { if (location.hash === '#' + id && !tab.offsetParent) show(); }, 300));
    }
    if (!document.getElementById('kv-style')) {
        const st = document.createElement('style');
        st.id = 'kv-style';
        st.textContent = `
.kv-box { text-align: left; font-size: 14px; max-width: 980px; margin: 0 auto; }
.kv-box h3 { margin: 18px 0 8px; font-size: 14px; text-transform: uppercase; letter-spacing: 1px; opacity: .8; }
.kv-box .kv-sub { opacity: .75; margin: 0 0 12px; }
.kv-box table { width: 100%; border-collapse: collapse; font-size: 13px; }
.kv-box th { text-align: left; font-weight: 600; opacity: .8; padding: 6px; cursor: pointer; white-space: nowrap; }
.kv-box td { padding: 5px 6px; border-top: 1px solid rgba(255,255,255,.1); vertical-align: top; }
.kv-box button { width: auto !important; height: auto !important; min-width: 0 !important; margin: 0 6px 6px 0 !important;
  padding: 7px 14px !important; border-radius: 10px !important; cursor: pointer; font-size: 13px !important;
  background: var(--color-2, #333) !important; color: var(--color-text, #fff) !important; border: 1px solid transparent !important; }
.kv-box button.kv-on { background: var(--color-4, #5a5) !important; color: var(--color-main, #000) !important; font-weight: 700; }
.kv-box input[type=search] { width: 260px; max-width: 100%; padding: 7px 12px; border-radius: 10px; border: 0; margin: 0 8px 8px 0; }
.kv-box .kv-cards { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 6px; }
.kv-box .kv-card { background: rgba(255,255,255,.06); border-radius: 12px; padding: 10px 14px; min-width: 120px; }
.kv-box .kv-card b { display: block; font-size: 22px; }
.kv-box .kv-bars { display: flex; align-items: flex-end; gap: 3px; height: 110px; padding-top: 6px; }
.kv-box .kv-bar { flex: 1; background: var(--color-4, #5a5); border-radius: 3px 3px 0 0; min-height: 2px; position: relative; }
.kv-box .kv-axis { display: flex; gap: 3px; font-size: 10px; opacity: .7; }
.kv-box .kv-axis span { flex: 1; text-align: center; }
.kv-box .kv-hbar { height: 8px; background: var(--color-4, #5a5); border-radius: 4px; }
.kv-box .kv-empty { opacity: .6; }`;
        document.head.appendChild(st);
    }
    return box;
};
window.fmdxEsc = window.fmdxEsc || (s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
window.fmdxApi = window.fmdxApi || (async (method, url) => {
    const r = await fetch(url, { method, credentials: 'same-origin' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    return r.json();
});
// Off-Air / Signal Alarm (page part): a Setup tab where an admin sets the thresholds and
// alert channels, sends a test alert, and sees the current state + recent events.
(function () {
    'use strict';
    const esc = window.fmdxEsc, api = window.fmdxApi;
    const ago = t => { if (!t) return ''; const s = Math.round((Date.now() - t) / 1000); if (s < 60) return 'just now'; const m = Math.round(s / 60); if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); if (h < 24) return h + ' h ago'; return Math.round(h / 24) + ' d ago'; };

    function addStyle() {
        if (document.getElementById('oa-style')) return;
        const st = document.createElement('style'); st.id = 'oa-style';
        st.textContent = '.oa-num{width:72px;padding:3px 6px;margin:0 6px 0 4px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit}' +
            '.oa-txt{width:min(360px,70vw);padding:3px 6px;margin:0 4px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit}' +
            '.oa-row{margin:7px 0}.oa-ok{color:#8d8;font-weight:700}.oa-bad{color:#f66;font-weight:700}';
        document.head.appendChild(st);
    }

    function statusLine(a) {
        if (!a.state.haveData) return '<span class="kv-sub">Waiting for tuner data…</span>';
        const bits = [];
        bits.push(a.state.signalAlarm ? '<span class="oa-bad">🔴 SIGNAL LOST</span>' : (a.settings.watchSignal ? '<span class="oa-ok">🟢 signal OK</span>' : '<span class="kv-sub">signal check off</span>'));
        bits.push(a.state.frozenAlarm ? '<span class="oa-bad">🔴 TUNER FROZEN</span>' : (a.settings.watchFrozen ? '<span class="oa-ok">🟢 tuner live</span>' : '<span class="kv-sub">frozen check off</span>'));
        return bits.join(' · ') + ` <span class="kv-sub">(${a.state.freq != null ? Number(a.state.freq).toFixed(1) + ' MHz' : ''}${a.state.sig != null ? ', ' + a.state.sig + ' dBf' : ''})</span>`;
    }
    function eventsTable(evs) {
        if (!evs || !evs.length) return '<div class="kv-empty">No events yet.</div>';
        return `<table><tr><th>When</th><th>Type</th><th></th><th>Detail</th></tr>${evs.slice(0, 30).map(e =>
            `<tr><td>${new Date(e.ts).toLocaleString()}</td><td>${e.type === 'signal' ? 'Signal' : 'Tuner'}</td>
            <td>${e.state === 'alarm' ? '<span class="oa-bad">alarm</span>' : '<span class="oa-ok">recovered</span>'}</td>
            <td class="kv-sub">${esc((e.msg || '').replace(/^[🔴🟢]\s*/, ''))}</td></tr>`).join('')}</table>`;
    }

    async function load(box) {
        let a; try { a = await api('GET', '/offairalarm/admin'); } catch (e) { box.innerHTML = `<div class="kv-empty">Could not load Off-Air Alarm (${esc(e.message)}).</div>`; return; }
        const s = a.settings;
        box.innerHTML = `
            <p class="kv-sub">Alerts you when this receiver goes off the air and when it comes back. It only watches — it never moves the tuner.</p>
            <div class="oa-row"><button data-toggle="enabled" class="${s.enabled ? 'kv-on' : ''}">${s.enabled ? 'Alarm ON' : 'Alarm OFF'}</button>
              <button data-act="test">🔔 Send test alert</button>
              <span class="kv-sub">${a.telegramAvailable ? 'Telegram ready' : 'no Telegram creds'}${s.discordSet ? ' · Discord set' : ''}</span></div>
            <h3>Current status</h3><div class="oa-row">${statusLine(a)}</div>
            <h3>Signal drop-out</h3>
            <div class="oa-row"><button data-toggle="watchSignal" class="${s.watchSignal ? 'kv-on' : ''}">${s.watchSignal ? 'On' : 'Off'}</button>
              alarm if signal stays below <input class="oa-num" data-k="minSignal" type="number" min="-10" max="80" value="${esc(s.minSignal)}"> dBf
              for <input class="oa-num" data-k="graceSeconds" type="number" min="5" max="3600" value="${esc(s.graceSeconds)}"> s,
              recovered after <input class="oa-num" data-k="recoverSeconds" type="number" min="0" max="600" value="${esc(s.recoverSeconds)}"> s.</div>
            <div class="kv-sub">Only fires if a station was actually being received, then dropped — a deliberate retune to a dead frequency won't alarm.</div>
            <h3>Tuner frozen</h3>
            <div class="oa-row"><button data-toggle="watchFrozen" class="${s.watchFrozen ? 'kv-on' : ''}">${s.watchFrozen ? 'On' : 'Off'}</button>
              alarm if the live data stops changing for <input class="oa-num" data-k="frozenSeconds" type="number" min="5" max="3600" value="${esc(s.frozenSeconds)}"> s (USB/tuner/feed dead).</div>
            <h3>Alerts</h3>
            <div class="oa-row">Repeat cooldown <input class="oa-num" data-k="cooldownMinutes" type="number" min="0" max="1440" value="${esc(s.cooldownMinutes)}"> min
              <button data-act="savenums">Save numbers</button></div>
            <div class="oa-row">Discord webhook <input class="oa-txt" data-k="discordWebhook" type="text" placeholder="${s.discordSet ? esc(s.discordWebhook) : 'https://discord.com/api/webhooks/…'}">
              <button data-act="savediscord">Save</button></div>
            <div class="kv-sub">Telegram uses the server's shared ~/.fmdx-telegram automatically. You can override it: token <input class="oa-num" data-k="telegramToken" type="text" style="width:120px"> chat <input class="oa-num" data-k="telegramChat" type="text" style="width:120px"> <button data-act="savetg">Save</button></div>
            <h3>Recent events</h3>${eventsTable(a.events)}`;
    }

    function num(box, k) { const el = box.querySelector(`input[data-k="${k}"]`); return el ? el.value : undefined; }
    async function saveKeys(box, keys) {
        const q = keys.map(k => { const v = num(box, k); return (v === undefined || v === '') ? null : k + '=' + encodeURIComponent(v); }).filter(Boolean).join('&');
        if (q) await api('POST', '/offairalarm/settings?' + q);
    }

    function setupPage() {
        let wired = false;
        window.fmdxSetupTab({ id: 'offairalarm', title: 'Off-Air Alarm', icon: 'fa-bell', onShow: box => {
            if (!wired) { wired = true; box.addEventListener('click', async e => {
                const b = e.target.closest('button'); if (!b) return; e.preventDefault(); const d = b.dataset;
                try {
                    if (d.toggle) { const cur = b.classList.contains('kv-on'); await api('POST', '/offairalarm/settings?' + d.toggle + '=' + (!cur)); return load(box); }
                    if (d.act === 'savenums') { await saveKeys(box, ['minSignal', 'graceSeconds', 'recoverSeconds', 'frozenSeconds', 'cooldownMinutes']); return load(box); }
                    if (d.act === 'savediscord') { await saveKeys(box, ['discordWebhook']); return load(box); }
                    if (d.act === 'savetg') { await saveKeys(box, ['telegramToken', 'telegramChat']); return load(box); }
                    if (d.act === 'test') { b.disabled = true; const r = await api('POST', '/offairalarm/test'); alert(`Test sent.\nTelegram: ${r.sentTelegram ? 'yes' : 'no creds'}\nDiscord: ${r.sentDiscord ? 'yes' : 'not set'}`); b.disabled = false; return; }
                } catch (err) { alert('Off-Air Alarm: ' + err.message); }
            }); }
            load(box);
            if (box._oaTimer) clearInterval(box._oaTimer);
            box._oaTimer = setInterval(() => { if (!document.hidden && box.offsetParent !== null) load(box); }, 15000);
        } });
    }

    function start() { addStyle(); setupPage(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
