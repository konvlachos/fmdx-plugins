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
// Reception History (page part):
//   - main page: a small read-only pill that lights up when the band is open
//   - Setup page: a "Reception History" tab where an admin sets the schedule, runs a sweep,
//     and sees the "receivable now" list, recent openings and the per-frequency history.
(function () {
    'use strict';
    const esc = window.fmdxEsc, api = window.fmdxApi;
    const ago = t => { if (!t) return ''; const s = Math.round((Date.now() - t) / 1000); if (s < 60) return 'just now'; const m = Math.round(s / 60); if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); if (h < 24) return h + ' h ago'; return Math.round(h / 24) + ' d ago'; };
    const inMin = t => { if (!t) return '—'; const s = Math.round((t - Date.now()) / 1000); if (s <= 0) return 'due'; const m = Math.round(s / 60); return m < 60 ? 'in ' + m + ' min' : 'in ' + Math.round(m / 60) + ' h'; };
    const f1 = f => Number(f).toFixed(1);

    function addStyle() {
        if (document.getElementById('rh-style')) return;
        const st = document.createElement('style'); st.id = 'rh-style';
        st.textContent = '.rh-num{width:70px;padding:3px 6px;margin:0 6px 0 4px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit}' +
            '.rh-row{margin:6px 0}.rh-open{color:#8d8;font-weight:700}';
        document.head.appendChild(st);
    }

    // ---------- main page: "band open" pill ----------
    function mainPage() {
        if (document.getElementById('plugins-tab')) return;        // not on the Setup page
        const pill = document.createElement('div'); pill.id = 'rh-pill';
        pill.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:99996;max-width:72vw;padding:7px 12px;border-radius:12px;' +
            'background:var(--color-2,#333);color:var(--color-text,#fff);border:1px solid var(--color-4,#888);box-shadow:0 4px 16px rgba(0,0,0,.4);font-size:13px;display:none';
        document.body.appendChild(pill);
        async function poll() {
            try {
                const s = await fetch('/receptionhistory/now', { credentials: 'same-origin', cache: 'no-store' }).then(r => r.ok ? r.json() : null);
                if (s && s.open) { pill.innerHTML = `📡 <b>Band open</b> — ${s.count} stations receivable`; pill.style.display = ''; }
                else pill.style.display = 'none';
            } catch (_) { /* ignore */ }
        }
        poll(); setInterval(() => { if (!document.hidden) poll(); }, 30000);
    }

    // ---------- Setup page ----------
    function nowTable(now) {
        if (!now || !now.stations || !now.stations.length) return `<div class="kv-empty">No sweep yet. Press “Sweep now”, or set a schedule below.</div>`;
        const rows = now.stations.slice(0, 60).map(s => `<tr><td>${f1(s.f)}</td><td>${s.sig == null ? '–' : s.sig + ' dBf'}</td>
            <td>${esc(s.name || s.ps || '')}</td><td>${esc(s.pi || '')}</td><td>${s.rds ? 'RDS' : ''}</td><td>${esc(s.dist || '')}</td>
            <td><button class="rh-link" data-hist="${f1(s.f)}" title="History">📈</button></td></tr>`).join('');
        return `<p class="kv-sub">${now.open ? '<span class="rh-open">📡 Band open</span> · ' : ''}${now.count} receivable · swept ${ago(now.ts)}</p>
            <table><tr><th>Freq</th><th>Signal</th><th>Name / PS</th><th>PI</th><th></th><th>Dist</th><th></th></tr>${rows}</table>`;
    }
    function openingsTable(list) {
        if (!list || !list.length) return `<div class="kv-empty">No openings recorded yet.</div>`;
        return `<table><tr><th>Started</th><th>Peak stations</th><th>Usual</th><th>Status</th></tr>${list.slice(0, 20).map(o =>
            `<tr><td>${new Date(o.start).toLocaleString()}</td><td>${o.peak}</td><td>~${o.base == null ? '?' : o.base}</td><td>${o.end ? 'ended ' + ago(o.end) : '<span class="rh-open">open now</span>'}</td></tr>`).join('')}</table>`;
    }
    function summaryTable(sum) {
        if (!sum || !sum.length) return `<div class="kv-empty">No frequencies logged yet.</div>`;
        return `<table><tr><th>Freq</th><th>Receivable</th><th>Best</th><th>Name / PS</th><th>Last heard</th><th></th></tr>${sum.slice(0, 120).map(e =>
            `<tr><td>${f1(e.freq)}</td><td>${e.pct == null ? '–' : e.pct + '%'} <span class="kv-sub">(${e.seen})</span></td>
            <td>${e.bestSig == null ? '–' : e.bestSig + ' dBf'}</td><td>${esc(e.name || e.ps || '')}</td><td>${ago(e.lastTs)}</td>
            <td><button class="rh-link" data-hist="${f1(e.freq)}" title="History">📈</button><button class="rh-link" data-del="${f1(e.freq)}" title="Delete">🗑</button></td></tr>`).join('')}</table>`;
    }

    async function load(box) {
        let a; try { a = await api('GET', '/receptionhistory/admin'); } catch (e) { box.innerHTML = `<div class="kv-empty">Could not load Reception History (${esc(e.message)}).</div>`; return; }
        const s = a.settings;
        const schBtns = a.schedules.map(x => `<button data-sch="${x}" class="${x === s.schedule ? 'kv-on' : ''}">${x === 'off' ? 'Off' : x === 'nightly' ? 'Nightly' : x + ' min'}</button>`).join('');
        const antSel = a.antennas.length > 1 ? `<div class="rh-row">Sweep on antenna:
            ${a.antennas.map(x => `<button data-ant="${x.z}" class="${x.z === s.sweepAntenna ? 'kv-on' : ''}">${esc(x.name)}</button>`).join('')}</div>` : '';
        const scanLine = a.scan && a.scan.active
            ? `<p class="kv-sub rh-scan">⏳ Sweeping <b>${a.scan.current != null ? f1(a.scan.current) + ' MHz' : '…'}</b> — ${a.scan.done}/${a.scan.total} (${a.scan.total ? Math.round(a.scan.done / a.scan.total * 100) : 0}%), <b>${a.scan.found}</b> receivable. <button data-act="cancel">■ Cancel</button></p>`
            : `<div class="rh-row">${a.hasCommandApi && !s.passiveOnly ? `<button data-act="sweep">▶ Sweep now (${f1(a.band.lo)}–${f1(a.band.hi)} MHz)</button>` : `<span class="kv-sub">${!a.hasCommandApi ? 'This FM-DX build has no command API, so sweeps are unavailable — passive history still works.' : 'Passive-only mode: sweeps are off.'}</span>`}</div>`;
        box.innerHTML = `
            <p class="kv-sub">Remembers what this site can hear over time. It sweeps the band on a reference antenna (only when nobody is listening, for scheduled sweeps), builds a <b>receivable-now</b> list, and flags band <b>openings</b>. Passive history is always on.</p>
            <h3>Schedule</h3><div>${schBtns}</div>
            <div class="kv-sub">Scheduled sweeps run only when nobody has listened for <input class="rh-num" data-k="quietMinutes" type="number" min="0" max="120" value="${esc(s.quietMinutes)}"> min.</div>
            <h3>Sweep settings</h3>
            <div class="rh-row">Receivable at ≥ <input class="rh-num" data-k="scanThreshold" type="number" min="0" max="80" value="${esc(s.scanThreshold)}"> dBf · sample <input class="rh-num" data-k="depthMs" type="number" min="300" max="5000" step="100" value="${esc(s.depthMs)}"> ms/channel</div>
            <div class="rh-row">Opening = <input class="rh-num" data-k="openingDelta" type="number" min="1" max="100" value="${esc(s.openingDelta)}"> stations above normal · keep history <input class="rh-num" data-k="retentionDays" type="number" min="1" max="365" value="${esc(s.retentionDays)}"> days</div>
            ${antSel}
            <div class="rh-row">
                <button data-toggle="passiveOnly" class="${s.passiveOnly ? 'kv-on' : ''}">Passive only (never move tuner)</button>
                <button data-toggle="publicPanel" class="${s.publicPanel ? 'kv-on' : ''}">Show “receivable now” to listeners</button>
                <button data-toggle="alertTelegram" class="${s.alertTelegram ? 'kv-on' : ''}">Telegram opening alerts${a.telegramAvailable ? '' : ' (no creds)'}</button>
                <button data-act="savenums">Save numbers</button>
            </div>
            <h3>Status</h3>
            <div class="kv-sub">${a.status.totalSweeps} sweep(s) recorded · last ${a.status.lastSweepTs ? ago(a.status.lastSweepTs) : 'never'} · next ${s.schedule === 'off' ? 'manual only' : inMin(a.status.nextDueTs)} · ${a.listeners} listening${a.status.openNow ? ' · <span class="rh-open">band open now</span>' : ''}</div>
            ${scanLine}
            <h3>Receivable now</h3><div class="rh-now">${nowTable(a.now)}</div>
            <h3>Recent openings</h3>${openingsTable(a.openings)}
            <h3>By frequency <button class="rh-link" data-act="clearall">Clear all</button></h3>${summaryTable(a.summary)}`;
        if (a.scan && a.scan.active) pollScan(box);
    }

    let polling = false;
    async function pollScan(box) {
        if (polling) return; polling = true;
        try {
            while (true) {
                await new Promise(r => setTimeout(r, 1500));
                let s; try { s = await api('GET', '/receptionhistory/scan/status'); } catch (_) { break; }
                if (!s || !s.active) break;
                const el = box.querySelector('.rh-scan');
                if (el) el.innerHTML = `⏳ Sweeping <b>${s.current != null ? f1(s.current) + ' MHz' : '…'}</b> — ${s.done}/${s.total} (${s.total ? Math.round(s.done / s.total * 100) : 0}%), <b>${s.found}</b> receivable. <button data-act="cancel">■ Cancel</button>`;
            }
        } finally { polling = false; load(box); }
    }

    function num(box, k) { const el = box.querySelector(`input[data-k="${k}"]`); return el ? el.value : undefined; }
    async function saveNums(box) {
        const q = ['quietMinutes', 'scanThreshold', 'depthMs', 'openingDelta', 'retentionDays'].map(k => { const v = num(box, k); return v === undefined || v === '' ? null : k + '=' + encodeURIComponent(v); }).filter(Boolean).join('&');
        if (q) await api('POST', '/receptionhistory/settings?' + q);
    }

    function setupPage() {
        let wired = false;
        window.fmdxSetupTab({ id: 'receptionhistory', title: 'Reception History', icon: 'fa-chart-line', onShow: box => {
            if (!wired) { wired = true; box.addEventListener('click', async e => {
                const b = e.target.closest('button'); if (!b) return; e.preventDefault();
                const d = b.dataset;
                try {
                    if (d.sch !== undefined) { await api('POST', '/receptionhistory/settings?schedule=' + encodeURIComponent(d.sch)); return load(box); }
                    if (d.ant !== undefined) { await api('POST', '/receptionhistory/settings?sweepAntenna=' + encodeURIComponent(d.ant)); return load(box); }
                    if (d.toggle) { const cur = b.classList.contains('kv-on'); await api('POST', '/receptionhistory/settings?' + d.toggle + '=' + (!cur)); return load(box); }
                    if (d.act === 'savenums') { await saveNums(box); return load(box); }
                    if (d.act === 'cancel') { await api('POST', '/receptionhistory/scan/cancel'); b.disabled = true; b.textContent = 'Cancelling…'; return; }
                    if (d.act === 'sweep') { await saveNums(box); if (!confirm('Sweep the band now? It briefly takes over the tuner — if anyone is listening their audio will flicker.')) return; await api('POST', '/receptionhistory/scan'); return load(box); }
                    if (d.act === 'clearall') { if (!confirm('Delete ALL reception history? This cannot be undone.')) return; await api('POST', '/receptionhistory/clear'); return load(box); }
                    if (d.del) { if (!confirm('Delete the history for ' + d.del + ' MHz?')) return; await api('POST', '/receptionhistory/clear?freq=' + encodeURIComponent(d.del)); return load(box); }
                    if (d.hist) { const h = await api('GET', '/receptionhistory/history?freq=' + encodeURIComponent(d.hist)); const st = h.stats || {};
                        alert(`${d.hist} MHz\n${st.name || st.lastPs || '(no name)'}\nReceivable in ${st.seen || 0} of ${h.totalSweeps || 0} sweeps\nBest ${st.bestSig == null ? '?' : st.bestSig} dBf · last ${st.lastSig == null ? '?' : st.lastSig} dBf\nObservations on file: ${(h.timeline || []).length}`); return; }
                } catch (err) { alert('Reception History: ' + err.message); }
            }); }
            load(box);
        } });
    }

    function start() { addStyle(); setupPage(); mainPage(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
