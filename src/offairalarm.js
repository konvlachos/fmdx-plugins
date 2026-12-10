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
