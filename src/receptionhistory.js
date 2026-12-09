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
