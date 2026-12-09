// Energy ID Optimizer page (KI-Modul, HTW Berlin, CASO AP3)
// Compares all software of one Energy ID category with the public measurements of Green Coding
// (no own run needed) and shows the LLM recommendations per use case.
// All data comes through the local agent (tools/ai_agent.py): it computes the comparison with
// skills/gmt-energy-optimizer/scripts/gmt_bundle.py and holds the LLM API key. The browser never sees the key.
(() => {
    const AGENT = (typeof AI_AGENT_URL !== 'undefined') ? AI_AGENT_URL : 'http://127.0.0.1:9143';
    const ENERGY_ID_RUN = 'https://metrics.green-coding.io/stats.html?id=';
    const COLORS = {red: '#db2828', orange: '#f2711c', yellow: '#fbbd08', green: '#21ba45', blue: '#2185d0'};
    const CRIT_TEXT = {red: 'hohe Wirkung', orange: 'relevant', yellow: 'gering', green: 'bereits gut', blue: 'Info'};
    const ORDER = {red: 0, orange: 1, yellow: 2, green: 3, blue: 4};
    const DE = {high: 'hoch', medium: 'mittel', low: 'niedrig'};
    const LEVER = {software_config: 'Softwarekonfiguration', time_place: 'Zeit & Ort', os_runtime: 'OS & Laufzeit',
                   algorithm: 'Algorithmen', alternative_software: 'Alternative Software', sbom: 'Bibliotheken'};
    const BASIS = {measured: 'gemessen', energy_id: 'Energy-ID-Vergleich', projected: 'hochgerechnet',
                   upper_bound: 'Obergrenze', computed: 'berechnet', peer_comparison: 'Vergleich mit ähnlicher Software'};
    const GOOD = '#21ba45', MID = '#2185d0', BAD = '#db2828', GREY = '#bbbbbb';
    const LIFECYCLE = {task: 'Aufgabe gesamt (Benchmark)', boot_runtime: 'Start + Benchmark', boot: 'Nur Start (Boot)',
                       installation: 'Nur Installation (Image, Setup)'};
    const PHASE_COLORS = ['#767676', '#a333c8', '#2185d0', '#00b5ad', '#21ba45', '#fbbd08', '#f2711c', '#db2828', '#e03997', '#6435c9'];

    let categories = [];
    let bundle = null;
    let agentInfo = null;
    const charts = {};

    const $id = (id) => document.getElementById(id);
    const el = (tag, text, className, style) => {
        const e = document.createElement(tag);
        if (text != null) e.textContent = text;
        if (className) e.className = className;
        if (style) e.style.cssText = style;
        return e;
    };
    const show = (id, on = true) => { $id(id).style.display = on ? '' : 'none'; };
    const num = (v, digits = 2) => (v == null || Number.isNaN(v)) ? '–'
        : Number(v).toLocaleString('de-DE', {maximumFractionDigits: digits, minimumFractionDigits: 0});

    const agent = async (path, method = 'GET', payload = undefined) => {
        const headers = {'X-GMT-AI': '1'};
        if (payload !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(AGENT + path, {method, headers, body: payload !== undefined ? JSON.stringify(payload) : undefined});
        let body = {};
        try { body = await res.json(); } catch (e) { /* empty */ }
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        return body;
    };
    const query = () => {
        const p = new URLSearchParams({name: $id('eo-category').value, machine: $id('eo-machine').value || 'all'});
        return p.toString();
    };

    // ---------- start ----------
    const init = async () => {
        try {
            agentInfo = await (await fetch(AGENT + '/status')).json();
        } catch (err) {
            $id('eo-agent').textContent = '';
            show('eo-offline');
            return;
        }
        const st = $id('eo-agent');
        st.textContent = 'Lokaler KI-Agent verbunden';
        st.appendChild(el('span', agentInfo.model || '', 'ui tiny basic label'));
        if (!agentInfo.ready) st.appendChild(el('span', 'kein API-Key: nur Datenvergleich', 'ui tiny orange basic label'));
        if (!(agentInfo.features || []).includes('category')) {
            showError('Der laufende Agent kennt den Kategorie-Modus noch nicht. Bitte den Agenten neu starten.');
            return;
        }
        try {
            categories = (await agent('/categories')).categories || [];
        } catch (err) {
            showError('Kategorien konnten nicht geladen werden: ' + err.message);
            return;
        }
        const sel = $id('eo-category');
        const ph = el('option', '– Kategorie wählen –'); ph.value = ''; sel.appendChild(ph);
        categories.forEach(c => {
            const o = el('option', `${c.category} (${c.n_software} Programme)`);
            o.value = c.category;
            sel.appendChild(o);
        });
        const params = new URLSearchParams(window.location.search);
        const wanted = params.get('category');
        // first visit: nothing selected, the user picks a category (from the menu or the tiles below)
        sel.value = categories.some(c => c.category === wanted) ? wanted : '';
        fillMachines(params.get('machine'));
        sel.addEventListener('change', () => { fillMachines(); load(); });
        renderStartTiles();
        $id('eo-machine').addEventListener('change', load);
        $id('eo-task').addEventListener('change', renderTask);
        $id('eo-lifecycle').addEventListener('change', renderRanking);
        $id('eo-ai-button').addEventListener('click', runAnalysis);
        if ((agentInfo.features || []).includes('compare')) {
            show('eo-compare-button', !!$id('eo-category').value);
            $id('eo-compare-button').addEventListener('click', openCompare);
            $id('eo-compare-close').addEventListener('click', () => show('eo-compare', false));
            $id('eo-run').addEventListener('change', () => { $id('eo-reference').value = ''; runCompare(); });
            $id('eo-reference').addEventListener('change', runCompare);
        }
        if ((agentInfo.features || []).includes('local_run')) {
            $id('eo-lr-scenario').addEventListener('change', fillSources);
            $id('eo-lr-source').addEventListener('change', updateRunHint);
            $id('eo-lr-start').addEventListener('click', startLocalRun);
            $id('eo-lr-stop').addEventListener('click', stopLocalRun);
        }
        if ((agentInfo.features || []).includes('new_software')) {
            $id('eo-newsw-button').addEventListener('click', openNewSoftware);
            $id('eo-newsw-close').addEventListener('click', () => { show('eo-newsw', false); clearTimeout(nsTimer); });
            $id('eo-ns-start').addEventListener('click', startNewSoftware);
            $id('eo-ns-stop').addEventListener('click', async () => { try { renderNsRun(await agent('/local-run/stop', 'POST')); } catch (e) { /* poll */ } });
            $id('eo-ns-pick').addEventListener('change', applyNsPick);
        }
        if ((agentInfo.features || []).includes('run_settings')) {
            show('eo-lr-settings-button');
            show('eo-ns-settings-button');
            $id('eo-lr-settings-button').addEventListener('click', () => toggleSettings('eo-lr-settings-slot'));
            $id('eo-ns-settings-button').addEventListener('click', () => toggleSettings('eo-ns-settings-slot'));
            $id('eo-lr-settings-save').addEventListener('click', saveSettings);
            $id('eo-lr-settings-reset').addEventListener('click', () => saveSettings(true));
            loadSettings(false);
        }
        window.addEventListener('resize', () => [...Object.values(charts), ...aiCharts].forEach(c => c && c.resize()));
        show('eo-controls');
        await load();
        if ((agentInfo.features || []).includes('local_run')) {
            // a measurement started earlier is still running (page reloaded): show it
            try {
                const st = await agent('/local-run/status');
                if (st.state === 'running') {
                    if (st.kind === 'new_software' && /compression/i.test($id('eo-category').value)) openNewSoftware();
                    else if ($id('eo-category').value && st.kind !== 'new_software') openCompare();
                    else $id('eo-start-note').textContent = `Gerade läuft eine lokale Messung (${st.software} · ${st.filename}). Wähle die passende Kategorie, um den Fortschritt zu sehen.`;
                }
            } catch (err) { /* ignore */ }
        }
    };

    // ---------- start screen: hero with a power trace, categories as an index ----------
    const SVGNS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs) => { const e = document.createElementNS(SVGNS, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); return e; };

    const drawTrace = () => {
        // schematic power curve through the phases GMT measures: baseline, installation, boot, idle, runtime
        const svg = $id('eo-trace');
        svg.innerHTML = '';
        const defs = svgEl('defs', {});
        const grad = svgEl('linearGradient', {id: 'eo-trace-grad', x1: 0, y1: 0, x2: 0, y2: 1});
        grad.appendChild(svgEl('stop', {offset: '0%', 'stop-color': '#67a98b', 'stop-opacity': 0.28}));
        grad.appendChild(svgEl('stop', {offset: '100%', 'stop-color': '#67a98b', 'stop-opacity': 0}));
        defs.appendChild(grad); svg.appendChild(defs);
        const phases = [['Baseline', 0, 150, 112], ['Installation', 150, 330, 70], ['Boot', 330, 420, 52],
                        ['Idle', 420, 560, 108], ['Runtime', 560, 1000, 34]];
        let seed = 7;
        const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
        const pts = [];
        const labels = $id('eo-trace-labels');
        labels.innerHTML = '';
        phases.forEach(([name, x0, x1, level], i) => {
            if (i > 0) svg.appendChild(svgEl('line', {x1: x0, y1: 0, x2: x0, y2: 150, class: 'eo-phase-rule'}));
            const label = el('span', name, 'eo-phase'); label.style.left = (x0 / 10) + '%'; labels.appendChild(label);
            for (let x = x0; x <= x1; x += 6) {
                const wobble = name === 'Runtime' ? (rnd() - 0.5) * 26 + Math.sin(x / 23) * 9 : (rnd() - 0.5) * 7;
                pts.push([x, Math.max(40, Math.min(146, level + wobble + 10))]);
            }
        });
        const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
        svg.appendChild(svgEl('path', {d: d + ' L1000 150 L0 150 Z', class: 'eo-trace-fill'}));
        svg.appendChild(svgEl('path', {d, class: 'eo-trace-line'}));
    };

    const renderStartTiles = () => {
        const allSoftware = new Set(categories.flatMap(c => c.software));
        const facts = $id('eo-hero-facts');
        facts.innerHTML = '';
        [[categories.length, 'Kategorien'], [allSoftware.size, 'Programme'],
         [new Set(categories.flatMap(c => c.machines.map(m => m.machine_id))).size, 'Referenzmaschinen']].forEach(([v, l]) => {
            const d = el('div'); d.appendChild(el('dt', l)); d.appendChild(el('dd', num(v, 0))); facts.appendChild(d);
        });
        const heroText = facts.parentNode;
        heroText.querySelectorAll('.eo-hero-status').forEach(n => n.remove());
        const st = el('div', null, 'eo-hero-status');
        st.appendChild(el('span', null, 'eo-dot'));
        st.appendChild(document.createTextNode(agentInfo && agentInfo.ready
            ? `KI-Analyse bereit (${agentInfo.model})` : 'Datenvergleich bereit, KI-Analyse braucht einen API-Key'));
        heroText.appendChild(st);
        drawTrace();

        const box = $id('eo-start-tiles');
        box.innerHTML = '';
        categories.forEach(c => {
            const row = el('button', null, 'eo-row');
            row.type = 'button';
            row.setAttribute('role', 'listitem');
            row.setAttribute('aria-label', `${c.category}, ${c.n_software} Programme`);
            row.appendChild(el('span', c.category, 'eo-row-name'));
            const count = el('span', null, 'eo-row-count');
            const ticks = el('span', null, 'eo-ticks');
            for (let i = 0; i < Math.min(c.n_software, 16); i++) ticks.appendChild(el('i'));
            count.appendChild(ticks);
            count.appendChild(el('span', `${c.n_software} Programme`, 'eo-row-n'));
            row.appendChild(count);
            row.appendChild(el('span', c.software.slice(0, 4).join(', ') + (c.software.length > 4 ? ' und weitere' : ''), 'eo-row-examples'));
            if (categories.indexOf(c) === Math.ceil(categories.length / 2)) row.classList.add('eo-col-start');
            row.addEventListener('click', () => {
                $id('eo-category').value = c.category;
                fillMachines();
                load();
                window.scrollTo({top: 0, behavior: 'smooth'});
            });
            box.appendChild(row);
        });
    };

    const fillMachines = (wanted) => {
        const cat = categories.find(c => c.category === $id('eo-category').value);
        const sel = $id('eo-machine');
        sel.innerHTML = '';
        sel.disabled = !cat;
        show('eo-compare-button', !!cat && (agentInfo.features || []).includes('compare'));
        show('eo-newsw-button', !!cat && /compression/i.test(cat.category) && (agentInfo.features || []).includes('new_software'));
        if (!cat) {
            const o = el('option', '– zuerst eine Kategorie wählen –'); o.value = ''; sel.appendChild(o);
            $id('eo-software-list').textContent = '';
            return;
        }
        cat.machines.forEach(m => {
            const o = el('option', (m.machine || `Maschine ${m.machine_id}`) + (m.n_software ? ` – ${m.n_software} Programme` : ''));
            o.value = m.machine_id;
            sel.appendChild(o);
        });
        if (cat.machines.length > 1) {
            const o = el('option', 'Alle Maschinen (Aufgaben getrennt je Maschine)');
            o.value = 'all';
            sel.appendChild(o);
        }
        const most = [...cat.machines].sort((a, b) => (b.n_software || 0) - (a.n_software || 0))[0];
        if (most) sel.value = String(most.machine_id);
        if (wanted && [...sel.options].some(o => o.value === wanted)) sel.value = wanted;
        $id('eo-software-list').textContent = 'Programme: ' + cat.software.join(', ');
    };

    const showError = (msg) => {
        const e = $id('eo-error');
        e.textContent = msg;
        show('eo-error');
    };

    // ---------- load one category ----------
    const load = async () => {
        show('eo-error', false);
        show('eo-compare', false);
        show('eo-newsw', false);
        const none = !$id('eo-category').value;
        show('eo-start', none);
        show('eo-intro', !none);
        show('eo-controls', !none);
        if (none) drawTrace();
        if (none) {
            show('eo-result', false);
            show('eo-loading', false);
            window.history.replaceState(null, '', window.location.pathname);
            return;
        }
        show('eo-result', false);
        show('eo-loading');
        $id('eo-loading-text').textContent = 'Lade Messdaten aus Energy ID … beim ersten Aufruf einer Kategorie kann das einige Minuten dauern, danach kommt sie aus dem Cache.';
        const q = query();
        window.history.replaceState(null, '', '?' + new URLSearchParams({category: $id('eo-category').value, machine: $id('eo-machine').value}));
        try {
            const b = await agent('/category?' + q);
            if (q !== query()) return; // selection changed meanwhile
            bundle = b;
        } catch (err) {
            show('eo-loading', false);
            showError('Vergleich konnte nicht berechnet werden: ' + err.message);
            return;
        }
        show('eo-loading', false);
        show('eo-result');
        fillLifecycle();
        renderKPIs();
        renderRanking();
        fillTasks();
        renderTradeoff();
        renderNotes();
        loadFindings();
    };

    // ---------- KPIs ----------
    const lifecycle = () => $id('eo-lifecycle').value || 'task';
    const factorOf = (s, lc) => lc === 'task' ? s.energy_factor_geomean : ((s.lifecycle_factor_geomean || {})[lc] ?? null);
    const summary = (lc = 'task') => (bundle.software_summary || []).filter(s => factorOf(s, lc) != null)
        .sort((a, b) => factorOf(a, lc) - factorOf(b, lc));

    const fillLifecycle = () => {
        const sel = $id('eo-lifecycle');
        const prev = sel.value;
        sel.innerHTML = '';
        const avail = new Set(['task']);
        (bundle.software_summary || []).forEach(s => Object.keys(s.lifecycle_factor_geomean || {}).forEach(k => avail.add(k)));
        Object.entries(LIFECYCLE).forEach(([k, label]) => {
            if (!avail.has(k)) return;
            const o = el('option', label); o.value = k; sel.appendChild(o);
        });
        sel.value = avail.has(prev) ? prev : 'task';
        show('eo-lifecycle-box', avail.size > 1);
    };

    const renderKPIs = () => {
        const box = $id('eo-kpis');
        box.innerHTML = '';
        const s = summary();
        const stat = (value, label) => {
            const d = el('div', null, 'statistic');
            d.appendChild(el('div', value, 'value'));
            d.appendChild(el('div', label, 'label'));
            box.appendChild(d);
        };
        stat(num(bundle.n_software, 0), 'Programme verglichen');
        stat(num(bundle.n_tasks, 0), 'Aufgaben');
        stat(s.length ? s[0].software : '–', 'insgesamt am sparsamsten');
        const spread = s.length > 1 ? s[s.length - 1].energy_factor_geomean / s[0].energy_factor_geomean : null;
        stat(spread ? '× ' + num(spread, 1) : '–', 'Unterschied sparsamstes / teuerstes');
    };

    const chart = (id) => {
        if (charts[id]) charts[id].dispose();
        charts[id] = echarts.init($id(id));
        return charts[id];
    };

    // ---------- overall ranking ----------
    const renderRanking = () => {
        const lc = lifecycle();
        const s = summary(lc);
        $id('eo-ranking-chart').style.height = Math.max(220, 40 * s.length + 80) + 'px';
        const c = chart('eo-ranking-chart');
        c.setOption({
            grid: {left: 120, right: 70, top: 10, bottom: 40},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, formatter: (p) => {
                const x = s[p[0].dataIndex];
                return `<b>${echarts.format.encodeHTML(x.software)}</b><br>${LIFECYCLE[lc]}: ${num(factorOf(x, lc), 3)} × Median`
                    + (lc === 'task' ? `<br>zuordenbare Energie: ${num(x.attributable_factor_geomean, 3)}`
                       + `<br>Bester in ${x.best_in_tasks} von ${x.tasks_compared} Aufgaben` : '')
                    + (x.compression_ratio_100mb ? `<br>Kompressionsrate (100 MB): ${num(x.compression_ratio_100mb, 2)}` : '');
            }},
            xAxis: {type: 'log', name: 'Faktor ggü. Median (log)', nameLocation: 'middle', nameGap: 26,
                    min: (v) => Math.min(v.min, 1) / 1.5, max: (v) => Math.max(v.max, 1) * 1.5,
                    axisLabel: {showMinLabel: false, showMaxLabel: false, formatter: (v) => num(v, 2)}},
            yAxis: {type: 'category', inverse: true, data: s.map(x => x.software)},
            series: [{
                type: 'bar',
                data: s.map(x => { const f = factorOf(x, lc); return {value: f,
                    itemStyle: {color: f < 0.8 ? GOOD : (f > 1.25 ? BAD : MID)}}; }),
                label: {show: true, position: 'right', formatter: (p) => '× ' + num(p.value, 2)},
                markLine: {silent: true, symbol: 'none', data: [{xAxis: 1}], lineStyle: {color: '#888', type: 'dashed'},
                           label: {show: false}},
            }],
        });
        renderBestPerTask();
    };

    // ---------- best program per task (follows the lifecycle selector) ----------
    const renderBestPerTask = () => {
        const lc = lifecycle();
        const multi = (bundle.machines || []).length > 1;
        const items = (bundle.tasks || []).map((t, i) => [t, i])
            .filter(([t]) => (t.lifecycle || 'task') === lc && t.n_comparable >= 2);
        const table = $id('eo-best-table');
        const wins = $id('eo-best-wins');
        table.innerHTML = ''; wins.innerHTML = '';
        show('eo-best-box', items.length > 0);
        if (!items.length) return;

        const hasRatio = items.some(([t]) => t.software.some(e => e.compression_ratio != null));
        const head = ['Aufgabe'];
        if (multi) head.push('Maschine');
        head.push('Am sparsamsten', 'Energie [J]', 'Platz 2', 'Ersparnis ggü. Platz 2');
        if (hasRatio) head.push('Stärkste Kompression');
        const thead = el('thead'); const hr = el('tr');
        head.forEach(h => hr.appendChild(el('th', h, ['Energie [J]', 'Ersparnis ggü. Platz 2'].includes(h) ? 'num' : null)));
        thead.appendChild(hr); table.appendChild(thead);

        const count = new Map();
        const tbody = el('tbody');
        items.forEach(([t, i]) => {
            const rows = t.software.filter(e => e.energy_j != null)
                .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99) || a.energy_j - b.energy_j);
            const best = rows[0]; const second = rows[1];
            if (!best) return;
            // programs whose difference to the best is within measurement noise share the win
            const tied = rows.slice(1).filter(e => e.beyond_noise_vs_best === false).map(e => e.software);
            if (!tied.length) count.set(best.software, (count.get(best.software) || 0) + 1);

            const tr = el('tr');
            tr.dataset.task = i;
            tr.title = 'Aufgabe unten im Detail anzeigen';
            const label = lc === 'task' ? t.task : (t.base_task || t.task);
            tr.appendChild(el('td', label));
            if (multi) tr.appendChild(el('td', t.machine, 'eo-best-machine'));
            const w = el('td', null, 'eo-best-name');
            w.appendChild(el('span', best.software));
            if (tied.length) w.appendChild(el('span', ' gleichauf mit ' + tied.join(', '), 'eo-best-tie'));
            tr.appendChild(w);
            tr.appendChild(el('td', num(best.energy_j), 'num'));
            tr.appendChild(el('td', second ? second.software : '–'));
            const lead = second && second.energy_j ? (1 - best.energy_j / second.energy_j) * 100 : null;
            tr.appendChild(el('td', lead == null ? '–' : (tied.length ? 'im Rauschen' : num(lead, 0) + ' %'),
                'num' + (tied.length ? ' eo-best-tie' : '')));
            if (hasRatio) {
                const r = rows.filter(e => e.compression_ratio != null).sort((a, b) => b.compression_ratio - a.compression_ratio)[0];
                tr.appendChild(el('td', r ? `${r.software} (${num(r.compression_ratio, 2)})` : '–'));
            }
            tr.addEventListener('click', () => {
                $id('eo-task').value = String(i);
                renderTask();
                $id('eo-task').closest('.segment').scrollIntoView({behavior: 'smooth', block: 'start'});
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);

        // clear wins per program, shared (noise) wins are not counted
        const sorted = [...count.entries()].sort((a, b) => b[1] - a[1]);
        if (sorted.length) {
            wins.appendChild(el('span', 'Klar vorn: ', 'eo-best-wins-label'));
            sorted.forEach(([n, k]) => wins.appendChild(el('span', `${n} ${k}×`, 'ui basic label')));
        }
    };

    // ---------- per task ----------
    const fillTasks = () => {
        const sel = $id('eo-task');
        const prev = sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].textContent : null;
        sel.innerHTML = '';
        const multi = (bundle.machines || []).length > 1;
        const lcOrder = {task: 0, boot_runtime: 1, installation: 2, boot: 3, flow: 4};
        const groups = new Map();
        (bundle.tasks || []).forEach((t, i) => {
            const key = (t.base_task || t.task) + (multi ? ` (${t.machine})` : '');
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push([t, i]);
        });
        groups.forEach((items, key) => {
            const parent = items.length > 1 ? el('optgroup') : sel;
            if (items.length > 1) { parent.label = key; sel.appendChild(parent); }
            items.sort((a, b) => (lcOrder[a[0].lifecycle] ?? 0) - (lcOrder[b[0].lifecycle] ?? 0));
            items.forEach(([t, i]) => {
                let label = t.task;
                if (items.length > 1) {
                    label = t.lifecycle && t.lifecycle !== 'task'
                        ? (t.lifecycle === 'flow' ? 'Schritt: ' : '') + t.task.slice((t.base_task || '').length).replace(/^\s*·\s*/, '')
                        : 'Gesamt (alle Schritte)';
                    label = (t.base_task || t.task) + ' – ' + label;
                }
                if (t.n_comparable < 2) label += '  (nicht vergleichbar)';
                const o = el('option', label + (multi && items.length <= 1 ? ` (${t.machine})` : ''));
                o.value = i;
                parent.appendChild(o);
            });
        });
        const same = prev && [...sel.options].find(o => o.textContent === prev);
        // prefer the largest workload, it is the least dominated by start-up cost
        const big = (bundle.tasks || []).findIndex(t => /100\s*MB/i.test(t.task) && /^compress/i.test(t.task));
        const firstOk = (bundle.tasks || []).findIndex(t => (t.lifecycle || 'task') === 'task' && t.n_comparable >= 2);
        sel.value = same ? same.value : String(big >= 0 ? big : Math.max(firstOk, 0));
        renderTask();
    };

    const unitInfo = (t) => {
        for (const e of t.software) {
            const k = Object.keys(e.energy_per_unit || {})[0];
            if (k) return {key: k, unit: e.energy_per_unit[k].unit};
        }
        return null;
    };

    const renderTask = () => {
        const t = (bundle.tasks || [])[Number($id('eo-task').value)];
        const table = $id('eo-task-table');
        table.innerHTML = '';
        if (!t) return;
        const rows = [...t.software].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99) || a.energy_j - b.energy_j);
        const unit = unitInfo(t);
        const hasRatio = rows.some(e => e.compression_ratio != null);
        renderPhases(t);

        const c = chart('eo-task-chart');
        c.setOption({
            grid: {left: 60, right: 20, top: 30, bottom: 60},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}},
            legend: {data: ['Energie gesamt', 'zuordenbar (über Leerlauf)']},
            xAxis: {type: 'category', data: rows.map(e => e.software), axisLabel: {interval: 0, rotate: rows.length > 6 ? 30 : 0}},
            yAxis: {type: 'value', name: 'J'},
            series: [
                {name: 'Energie gesamt', type: 'bar', data: rows.map(e => ({value: e.energy_j,
                    itemStyle: {color: e.rank === 1 ? GOOD : (e.beyond_noise_vs_best === false ? GREY : MID)}}))},
                {name: 'zuordenbar (über Leerlauf)', type: 'bar', data: rows.map(e => e.attributable_energy_j), itemStyle: {color: '#a0c8ef'}},
            ],
        });

        const head = ['Rang', 'Software', 'Energie [J]', 'zuordenbar [J]', 'Dauer [s]', 'Leistung [W]'];
        if (unit) head.push(`J pro ${unit.unit}`);
        head.push('× Median', '× Bester');
        if (hasRatio) head.push('Kompressionsrate', 'Pareto');
        head.push('Run');
        const thead = el('thead'); const hr = el('tr');
        head.forEach((h, i) => hr.appendChild(el('th', h, i >= 2 && h !== 'Run' && h !== 'Pareto' ? 'num' : null)));
        thead.appendChild(hr); table.appendChild(thead);

        const tbody = el('tbody');
        rows.forEach(e => {
            const tr = el('tr', null, e.rank === 1 ? 'eo-best' : (e.beyond_noise_vs_best === false ? 'eo-noise' : null));
            const td = (v, cls) => tr.appendChild(el('td', v, cls));
            td(e.ambiguous ? '?' : num(e.rank, 0));
            td(e.software);
            td(num(e.energy_j), 'num');
            td(e.attributable_energy_j == null ? '–' : num(e.attributable_energy_j) + (e.attributable_within_noise ? ' *' : ''), 'num');
            td(num(e.duration_s), 'num');
            td(num(e.power_w, 1), 'num');
            if (unit) td(num(((e.energy_per_unit || {})[unit.key] || {}).j_per_unit, 4), 'num');
            td(num(e.factor_vs_median, 2), 'num');
            td(num(e.factor_vs_best, 2), 'num');
            if (hasRatio) {
                td(num(e.compression_ratio, 2), 'num');
                const p = el('td', e.pareto_optimal ? '✔' : '', e.pareto_optimal ? 'eo-pareto' : null);
                if (e.pareto_optimal) p.title = 'Kein anderes Programm ist zugleich sparsamer und komprimiert stärker';
                tr.appendChild(p);
            }
            const a = el('a', 'Messung');
            a.href = ENERGY_ID_RUN + encodeURIComponent(e.run_id); a.target = '_blank'; a.rel = 'noopener noreferrer';
            const tdl = el('td'); tdl.appendChild(a); tr.appendChild(tdl);
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        const foot = el('tfoot'); const fr = el('tr');
        const fc = el('th', `Rauschschwelle ${num(t.noise_threshold_pct, 1)} % (${t.noise_source || ''}). `
            + '* zuordenbare Energie liegt im Messrauschen. Grau: nicht vom Besten unterscheidbar.');
        fc.colSpan = head.length;
        fr.appendChild(fc); foot.appendChild(fr); table.appendChild(foot);
    };

    // ---------- energy per phase of one benchmark (installation, boot, steps of the runtime) ----------
    const renderPhases = (t) => {
        const base = t.base_task || t.task;
        const parts = (bundle.tasks || []).filter(x => (x.base_task || x.task) === base && x.machine_id === t.machine_id
            && ['installation', 'boot', 'flow'].includes(x.lifecycle));
        show('eo-phase-box', parts.length >= 2);
        if (parts.length < 2) return;
        const order = {installation: 0, boot: 1, flow: 2};
        parts.sort((a, b) => order[a.lifecycle] - order[b.lifecycle]);
        const total = {};
        parts.forEach(p => p.software.forEach(e => { total[e.software] = (total[e.software] || 0) + (e.energy_j || 0); }));
        const sw = Object.keys(total).sort((a, b) => total[a] - total[b]);
        const name = (p) => p.lifecycle === 'installation' ? 'Installation' : p.lifecycle === 'boot' ? 'Start (Boot)'
            : p.task.slice(base.length).replace(/^\s*·\s*/, '');
        $id('eo-phase-sub').textContent = `${base}: wo die Energie anfällt. Fehlt ein Schritt bei einem Programm, hat es diesen Schritt nicht (anderes Szenario).`;
        $id('eo-phase-chart').style.height = Math.max(240, 38 * sw.length + 110) + 'px';
        const c = chart('eo-phase-chart');
        c.setOption({
            grid: {left: 110, right: 30, top: 50, bottom: 40},
            legend: {type: 'scroll', top: 0},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, valueFormatter: (v) => v == null ? '–' : num(v, 0) + ' J'},
            xAxis: {type: 'value', name: 'J', axisLabel: {formatter: (v) => num(v, 0)}},
            yAxis: {type: 'category', inverse: true, data: sw},
            series: parts.map((p, i) => {
                const by = Object.fromEntries(p.software.map(e => [e.software, e.energy_j]));
                return {name: name(p), type: 'bar', stack: 'phases', emphasis: {focus: 'series'},
                        itemStyle: {color: PHASE_COLORS[i % PHASE_COLORS.length]}, data: sw.map(s => by[s] ?? null)};
            }),
        });
        $id('eo-task-chart-head').textContent = 'Ausgewählt: ' + t.task;
    };

    // ---------- compression trade-off ----------
    const renderTradeoff = () => {
        const isCompression = /compress/i.test(bundle.category || '');
        show('eo-tradeoff', isCompression);
        if (!isCompression) return;
        const tasks = (bundle.tasks || []).filter(t => /^compress\s+\d/i.test(t.task));
        const t = tasks.sort((a, b) => parseInt(b.task.match(/\d+/)) - parseInt(a.task.match(/\d+/)))[0];
        const pts = t ? t.software.filter(e => e.compression_ratio != null) : [];
        show('eo-tradeoff-missing', pts.length === 0);
        show('eo-tradeoff-chart', pts.length > 0);
        if (!pts.length) { $id('eo-tradeoff-sub').textContent = ''; return; }
        $id('eo-tradeoff-sub').textContent = `${t.task}: links oben = sparsam und stark komprimierend. Grün = Pareto-optimal (kein Programm ist in beidem besser).`;
        const c = chart('eo-tradeoff-chart');
        c.setOption({
            grid: {left: 70, right: 40, top: 20, bottom: 50},
            tooltip: {trigger: 'item', formatter: (p) => `<b>${echarts.format.encodeHTML(p.data.name)}</b><br>Energie: ${num(p.data.value[0])} J`
                + `<br>Kompressionsrate: ${num(p.data.value[1], 2)} (${num(p.data.share, 1)} % der Originalgröße)`},
            xAxis: {type: 'log', name: 'Energie [J] (log)', nameLocation: 'middle', nameGap: 30,
                    axisLabel: {formatter: (v) => num(v, 0)}},
            yAxis: {type: 'value', name: 'Kompressionsrate', scale: true},
            series: [{
                // GMT ships a reduced ECharts build without the scatter series: a line without line does the same
                type: 'line', symbol: 'circle', symbolSize: 16, showSymbol: true, lineStyle: {opacity: 0},
                emphasis: {lineStyle: {opacity: 0}},
                data: pts.map(e => ({name: e.software, value: [e.energy_j, e.compression_ratio], share: e.compressed_share_pct,
                    itemStyle: {color: e.pareto_optimal ? GOOD : GREY}})),
                label: {show: true, position: 'right', formatter: (p) => p.data.name},
            }],
        });
    };

    // ---------- notes ----------
    const renderNotes = () => {
        const src = $id('eo-source');
        src.innerHTML = '';
        src.appendChild(document.createTextNode(`Quelle: ${bundle.source || 'Green Coding Energy ID'}; Energy-ID-Stand ${bundle.digest_generated_at || '?'}; berechnet ${bundle.generated_at || '?'}. `
            + `Maschine(n): ${(bundle.machines || []).map(m => m.machine).join(', ')}.`));
        const ul = $id('eo-notes');
        ul.innerHTML = '';
        (bundle.notes || []).forEach(n => ul.appendChild(el('li', n)));
    };

    // ---------- AI findings ----------
    const formatSaving = (s) => {
        if (!s || typeof s !== 'object' || !s.basis || s.basis === 'unknown') return null;
        const unit = s.unit || '%';
        let txt = null;
        if (s.min != null && s.max != null && s.min !== s.max) txt = `${num(s.min, 1)} bis ${num(s.max, 1)} ${unit}`;
        else if (s.value != null) txt = `${num(s.value, 1)} ${unit}`;
        else if (s.max != null) txt = `bis ${num(s.max, 1)} ${unit}`;
        if (!txt) return null;
        const target = {energy: 'Energie', co2: 'CO2'}[s.target || 'energy'] || s.target;
        return `${txt} ${target} (${BASIS[s.basis] || s.basis})`;
    };

    // ---------- AI recommendations: overview chart + cards with the measured data behind each one ----------
    const METRIC_DE = {energy_j: 'Energie', attributable_energy_j: 'zuordenbare Energie', factor_vs_median: '× Median',
                       attributable_factor_vs_median: 'zuordenbar × Median', factor_vs_best: '× Bester', energy_per_unit: 'pro Einheit',
                       duration_s: 'Dauer', power_w: 'Leistung', compression_ratio: 'Kompressionsrate', cv_pct: 'Streuung'};
    let aiCharts = [];

    // the task of a finding in the loaded category bundle ("phase" = task name), for the chart from measured data
    const taskOfFinding = (f) => {
        const tasks = (bundle && bundle.tasks) || [];
        const want = String(f.phase || '').trim();
        const sw = Array.isArray(f.software) ? f.software : [f.software].filter(Boolean);
        const comparable = (t) => t.software.filter(e => e.factor_vs_median != null).length >= 2;
        let t = tasks.find(x => x.task === want && comparable(x));
        if (!t && want) t = tasks.find(x => (x.lifecycle || 'task') === 'task' && want.includes(x.task) && comparable(x)
                                         && x.software.some(e => sw.includes(e.software)));
        return t || null;
    };

    const savingRange = (s) => {
        if (!s || typeof s !== 'object' || !s.basis || s.basis === 'unknown') return null;
        const lo = s.min ?? s.value, hi = s.max ?? s.value;
        if (lo == null && hi == null) return null;
        return {lo: Math.max(0, Math.min(lo ?? hi, hi ?? lo)), hi: Math.min(100, Math.max(lo ?? hi, hi ?? lo)), value: s.value, s};
    };

    const renderOverview = (findings) => {
        const box = $id('eo-ai-overview');
        // every recommendation except the blue data-limits one; trade-offs without a saving get a grey note instead of a bar
        const rows = findings.map((f, i) => {
            const r = savingRange(f.estimated_saving);
            return {f, i, r: r && (r.s.unit || '%') === '%' ? r : null};
        }).filter(x => x.f.criticality !== 'blue');
        show('eo-ai-overview', rows.filter(x => x.r).length >= 1 && rows.length >= 2);
        if (rows.length < 2) return;
        box.innerHTML = '';
        box.appendChild(el('div', 'Einsparpotenzial je Empfehlung (Klick führt zur Empfehlung)', 'eo-ai-overview-title'));
        const div = el('div', null, 'eo-ai-overview-chart');
        div.style.height = (46 * rows.length + 46) + 'px';
        box.appendChild(div);
        const ch = echarts.init(div);
        aiCharts.push(ch);
        const label = (x) => {
            const t = x.f.use_case || x.f.title || '';
            return t.length > 72 ? t.slice(0, 71) + '…' : t;
        };
        ch.setOption({
            grid: {left: Math.min(470, Math.round(div.clientWidth * 0.42)), right: 110, top: 8, bottom: 30},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, formatter: (p) => {
                const x = rows[p[0].dataIndex];
                if (!x.r) return `<b>${echarts.format.encodeHTML(x.f.title)}</b><br>keine Energieeinsparung angegeben: Abwägung (siehe Empfehlung)`;
                return `<b>${echarts.format.encodeHTML(x.f.title)}</b><br>Einsparung ${num(x.r.lo, 1)}${x.r.hi !== x.r.lo ? ' bis ' + num(x.r.hi, 1) : ''} %`
                    + `<br>Grundlage: ${BASIS[x.r.s.basis] || x.r.s.basis}`;
            }},
            xAxis: {type: 'value', min: 0, max: 100, axisLabel: {formatter: '{value} %', fontSize: 13}, splitLine: {lineStyle: {color: '#eee'}}},
            yAxis: {type: 'category', inverse: true, data: rows.map(label), axisTick: {show: false}, triggerEvent: true,
                    axisLabel: {color: '#333', fontSize: 14, width: Math.min(450, Math.round(div.clientWidth * 0.4)), overflow: 'truncate'}},
            series: [
                {type: 'bar', stack: 'r', silent: true, itemStyle: {color: 'transparent'}, data: rows.map(x => x.r ? x.r.lo : 0)},
                {type: 'bar', stack: 'r', barWidth: 18, data: rows.map(x => x.r
                    ? {value: Math.max(x.r.hi - x.r.lo, 1.2), itemStyle: {color: COLORS[x.f.criticality] || COLORS.blue, borderRadius: 9}}
                    : {value: 0.001, itemStyle: {color: 'transparent'}}),
                 label: {show: true, position: 'right', fontSize: 14, formatter: (p) => {
                     const x = rows[p.dataIndex];
                     if (!x.r) return '{na|keine Einsparung (Abwägung)}';
                     return '{v|' + (x.r.hi !== x.r.lo ? `${num(x.r.lo, 0)}–${num(x.r.hi, 0)} %` : `${num(x.r.hi, 0)} %`) + '}';
                 }, rich: {v: {color: '#333', fontWeight: 'bold', fontSize: 14}, na: {color: '#999', fontStyle: 'italic', fontSize: 13}}}},
            ],
        });
        // the whole row counts (label, bar and the empty space next to it), not only the bar itself
        const rowAt = (y) => {
            const g = ch.getModel().getComponent('grid').coordinateSystem.getRect();
            if (y < g.y || y > g.y + g.height) return -1;
            const idx = Math.floor((y - g.y) / (g.height / rows.length));
            return idx >= 0 && idx < rows.length ? idx : -1;
        };
        const unhover = () => document.querySelectorAll('.eo-fcard-hover').forEach(c => c.classList.remove('eo-fcard-hover'));
        let hovered = -1;
        const zr = ch.getZr();
        zr.on('mousemove', (e) => {
            const idx = rowAt(e.offsetY);
            zr.setCursorStyle(idx >= 0 ? 'pointer' : 'default');
            if (idx === hovered) return;
            hovered = idx;
            unhover();
            const card = idx >= 0 ? document.getElementById('eo-finding-' + rows[idx].i) : null;
            if (card) card.classList.add('eo-fcard-hover');
        });
        zr.on('globalout', () => { hovered = -1; unhover(); });
        zr.on('click', (e) => {
            const idx = rowAt(e.offsetY);
            if (idx >= 0) highlightFinding(rows[idx].i);
        });
    };

    // far below the task median AND far below what this software usually needs: more often a failed or skipped step
    const suspiciousEntry = (e) => {
        if (e.factor_vs_median == null || e.factor_vs_median >= 0.1) return false;
        const g = ((bundle && bundle.software_summary) || []).find(x => x.software === e.software);
        const usual = g ? g.energy_factor_geomean : null;
        return usual == null || e.factor_vs_median < 0.05 * usual;
    };

    // jump to a recommendation and let its card light up in its impact colour for a moment
    let highlightTimer = null;
    const highlightFinding = (i) => {
        const card = document.getElementById('eo-finding-' + i);
        if (!card) return;
        document.querySelectorAll('.eo-fcard-highlight').forEach(c => c.classList.remove('eo-fcard-highlight'));
        card.scrollIntoView({behavior: 'smooth', block: 'center'});
        void card.offsetWidth;  // restart the animation when the same card is clicked again
        card.classList.add('eo-fcard-highlight');
        clearTimeout(highlightTimer);
        highlightTimer = setTimeout(() => card.classList.remove('eo-fcard-highlight'), 4000);
    };

    const findingChart = (holder, f, t) => {
        const sw = Array.isArray(f.software) ? f.software : [f.software].filter(Boolean);
        const rows = t.software.filter(e => e.factor_vs_median != null).sort((x, y) => x.energy_j - y.energy_j);
        const energies = rows.map(e => e.energy_j);
        const median = energies.length ? [...energies].sort((x, y) => x - y)[Math.floor((energies.length - 1) / 2)] : null;
        holder.appendChild(el('div', `Energie je Programm: ${t.task}`, 'eo-fchart-title'));
        const div = el('div', null, 'eo-fchart');
        div.style.height = (19 * rows.length + 30) + 'px';
        holder.appendChild(div);
        const ch = echarts.init(div);
        aiCharts.push(ch);
        const lo = Math.min(...energies.filter(v => v > 0)), hi = Math.max(...energies);
        const useLog = lo > 0 && hi / lo > 40;  // e.g. 11 J vs. 7336 J: linear bars would hide the efficient ones
        ch.setOption({
            grid: {left: 86, right: 56, top: 2, bottom: 18},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, formatter: (p) => {
                const e = rows[p[0].dataIndex];
                return `<b>${echarts.format.encodeHTML(e.software)}</b><br>${num(e.energy_j, 1)} J, ${num(e.factor_vs_median, 2)} × Median`
                    + (e.compression_ratio != null ? `<br>Kompressionsrate ${num(e.compression_ratio, 2)}` : '');
            }},
            xAxis: useLog
                ? {type: 'log', min: Math.pow(10, Math.floor(Math.log10(lo))), axisLabel: {fontSize: 10, color: '#999', formatter: (v) => num(v, 0)}, splitLine: {lineStyle: {color: '#f0f0f0'}}}
                : {type: 'value', axisLabel: {fontSize: 10, color: '#999', formatter: (v) => num(v, 0)}, splitLine: {lineStyle: {color: '#f0f0f0'}}},
            yAxis: {type: 'category', inverse: true, data: rows.map(e => e.software), axisTick: {show: false},
                    axisLabel: {fontSize: 11, color: '#555', formatter: (v) => {
                        const e = rows.find(x => x.software === v);
                        const name = (e && suspiciousEntry(e) ? '⚠ ' : '') + v;
                        return sw.includes(v) ? `{rec|${name}}` : name;
                    },
                                rich: {rec: {fontWeight: 'bold', color: '#2a7f62', fontSize: 11}}}},
            series: [{type: 'bar', barWidth: 9, data: rows.map(e => ({value: e.energy_j, itemStyle: {
                          color: sw.includes(e.software) ? '#3d936f' : '#c9d1d9', borderRadius: [0, 3, 3, 0]}})),
                      label: {show: true, position: 'right', fontSize: 10, color: '#777', formatter: (p) => num(p.value, 0) + ' J'},
                      markLine: median != null ? {silent: true, symbol: 'none', label: {show: false},
                                                  lineStyle: {color: '#999', type: 'dashed'}, data: [{xAxis: median}]} : undefined}],
        });
        holder.appendChild(el('div', `Grün = empfohlen, gestrichelt = Median${useLog ? ', logarithmische Achse' : ''}.`, 'eo-fchart-note'));
        const odd = rows.filter(suspiciousEntry);
        if (odd.length) {
            const w = el('div', null, 'eo-fchart-warn');
            w.appendChild(el('b', '⚠ Auffällig niedrig: '));
            w.appendChild(document.createTextNode(odd.map(e => `${e.software} (${num(e.energy_j, 0)} J)`).join(', ')
                + '. Das ist oft ein abgebrochener Schritt im Energy-ID-Run und keine echte Effizienz. '));
            odd.forEach(e => {
                const a = el('a', `${e.software}-Run öffnen`, null, 'margin-right: 0.6em');
                a.href = ENERGY_ID_RUN + encodeURIComponent(e.run_id); a.target = '_blank'; a.rel = 'noopener noreferrer';
                w.appendChild(a);
            });
            holder.appendChild(w);
        }
    };

    const renderFindings = (result) => {
        aiCharts.forEach(c => c.dispose());
        aiCharts = [];
        const box = $id('eo-ai-cards');
        box.innerHTML = '';
        const findings = [...(result.findings || [])].sort((a, b) => (ORDER[a.criticality] ?? 9) - (ORDER[b.criticality] ?? 9));
        $id('eo-ai-sub').textContent = findings.length
            ? `${findings.length} Empfehlungen von ${result.model || 'der KI'}, erstellt ${(result.generated_at || '').slice(0, 16).replace('T', ' ')} UTC. Die Diagramme zeigen die Messwerte aus Energy ID.`
            : 'Noch keine Analyse für diese Auswahl.';
        renderOverview(findings);
        findings.forEach((f, i) => {
            const color = COLORS[f.criticality] || COLORS.blue;
            const info = f.criticality === 'blue';
            const card = el('article', null, 'eo-fcard' + (info ? ' eo-fcard-info' : ''), `--crit: ${color}`);
            card.id = 'eo-finding-' + i;

            // header: title, then one line with use case, software, saving and impact
            const head = el('header', null, 'eo-fcard-head');
            head.appendChild(el('h4', f.title, 'eo-fcard-title'));
            const meta = el('div', null, 'eo-fcard-meta');
            meta.appendChild(el('span', CRIT_TEXT[f.criticality] || f.criticality || 'Info', 'eo-fcard-crit'));
            const r = savingRange(f.estimated_saving);
            if (r && !info) {
                const txt = (r.s.unit || '%') === '%'
                    ? `${r.hi !== r.lo ? num(r.lo, 0) + '–' + num(r.hi, 0) : num(r.hi, 0)} % weniger ${({energy: 'Energie', co2: 'CO₂'})[r.s.target || 'energy'] || ''}`
                    : (formatSaving(r.s) || '');
                const sv = el('span', txt, 'eo-fcard-saving');
                sv.title = 'Grundlage: ' + (BASIS[r.s.basis] || r.s.basis);
                meta.appendChild(sv);
            }
            if (!r && !info) meta.appendChild(el('span', 'keine Energieeinsparung (Abwägung)', 'eo-fcard-tradeoff'));
            const sw = Array.isArray(f.software) ? f.software.join(', ') : f.software;
            if (sw && !info) meta.appendChild(el('span', sw, 'eo-fcard-sw'));
            if (f.use_case) meta.appendChild(el('span', f.use_case, 'eo-fcard-usecase'));
            head.appendChild(meta);
            card.appendChild(head);

            // body: the text is the main thing; the chart sits beside it as support
            const t = info ? null : taskOfFinding(f);
            const body = el('div', null, 'eo-fcard-body' + (t ? '' : ' eo-fcard-body-text'));
            const text = el('div', null, 'eo-fcard-textcol');
            text.appendChild(el('p', f.description || '', 'eo-fcard-text'));
            if (f.verify && f.verify !== '-') {
                const v = el('p', null, 'eo-fcard-verify');
                v.appendChild(el('b', 'So prüfen: '));
                v.appendChild(document.createTextNode(f.verify));
                text.appendChild(v);
            }
            const foot = el('div', null, 'eo-fcard-foot');
            const facts = [f.confidence ? 'Konfidenz ' + (DE[f.confidence] || f.confidence) : null,
                           f.effort ? 'Aufwand ' + (DE[f.effort] || f.effort) : null,
                           f.lever ? (LEVER[f.lever] || f.lever) : null].filter(Boolean);
            if (facts.length) foot.appendChild(el('span', facts.join(', '), 'eo-fcard-facts'));
            const ev = (f.evidence || []).filter(e => e && typeof e === 'object' && e.value != null);
            if (ev.length) {
                const swOfRun = {};
                ((bundle && bundle.tasks) || []).forEach(tk => tk.software.forEach(e => { if (e.run_id) swOfRun[e.run_id] = e.software; }));
                const det = el('details', null, 'eo-fcard-evidence');
                det.appendChild(el('summary', `Messwerte aus Energy ID (${ev.length})`));
                const ul = el('ul');
                ev.forEach(e => {
                    const li = el('li');
                    const unit = e.unit && e.unit !== 'ratio' ? ' ' + e.unit : '';
                    const who = swOfRun[e.run_id] ? swOfRun[e.run_id] + ': ' : '';
                    li.appendChild(document.createTextNode(`${who}${METRIC_DE[e.metric] || e.metric || ''} ${num(e.value, Math.abs(e.value) < 1 ? 4 : 1)}${unit}`
                        + (e.phase && (!t || e.phase !== t.task) ? ` (${e.phase})` : '') + ' '));
                    if (e.run_id) {
                        const a = el('a', 'Messung öffnen');
                        a.href = ENERGY_ID_RUN + encodeURIComponent(e.run_id); a.target = '_blank'; a.rel = 'noopener noreferrer';
                        li.appendChild(a);
                    }
                    ul.appendChild(li);
                });
                det.appendChild(ul);
                foot.appendChild(det);
            }
            if (typeof f.link === 'string' && /^https?:\/\//.test(f.link)) {
                const a = el('a', 'Mehr dazu', 'eo-fcard-link');
                a.href = f.link; a.target = '_blank'; a.rel = 'noopener noreferrer';
                foot.appendChild(a);
            }
            if (foot.childNodes.length) text.appendChild(foot);
            body.appendChild(text);
            if (t) {
                const side = el('aside', null, 'eo-fcard-chartcol');
                findingChart(side, f, t);
                body.appendChild(side);
            }
            card.appendChild(body);
            box.appendChild(card);
        });
        aiCharts.forEach(c => c.resize());
    };

    const loadFindings = async () => {
        $id('eo-ai-cards').innerHTML = '';
        $id('eo-ai-status').innerHTML = '';
        $id('eo-ai-button').disabled = !(agentInfo && agentInfo.ready);
        $id('eo-ai-button').title = agentInfo && agentInfo.ready ? '' : 'Agent ohne API-Key gestartet';
        try {
            const r = await agent('/category/findings?' + query());
            renderFindings(r || {});
            if (r && r.findings) $id('eo-ai-button').innerHTML = '<i class="redo icon"></i>Neu analysieren';
            else $id('eo-ai-button').innerHTML = '<i class="magic icon"></i>KI-Analyse starten';
        } catch (err) {
            renderFindings({});
        }
    };

    const runAnalysis = async () => {
        const btn = $id('eo-ai-button');
        const status = $id('eo-ai-status');
        btn.classList.add('loading'); btn.disabled = true;
        status.innerHTML = '';
        status.appendChild(el('div', 'Die KI wertet die Zahlen aus. Das dauert meist 30 Sekunden bis 3 Minuten. Liefert ein kostenloses Modell keine Antwort, fragt der Agent einmal nach, dann kann es bis zu 6 Minuten dauern. Das Fenster des Agenten zeigt den Fortschritt.', 'ui message'));
        try {
            const r = await agent('/category/analyze?' + query(), 'POST');
            status.innerHTML = '';
            renderFindings(r);
            btn.innerHTML = '<i class="redo icon"></i>Neu analysieren';
        } catch (err) {
            status.innerHTML = '';
            status.appendChild(el('div', 'KI-Analyse fehlgeschlagen: ' + err.message, 'ui negative message'));
        } finally {
            btn.classList.remove('loading'); btn.disabled = false;
        }
    };

    // ---------- comparison with a local run ----------
    const LC_SHORT = {task: 'gesamt', boot: 'Start', boot_runtime: 'Start + Benchmark', installation: 'Installation', flow: 'Schritt'};
    const SCOPE = (s) => !s ? '?' : s.startsWith('psu_ac') ? 'ganze Maschine an der Steckdose' : s.startsWith('rapl')
        ? `nur CPU/RAM (RAPL, ${s.replace('rapl_', '')})` : s;
    let comparison = null;

    const compareStatus = (text, cls = 'ui message', loading = false) => {
        const box = $id('eo-compare-status');
        box.innerHTML = '';
        if (!text) return;
        const msg = el('div', null, cls, loading ? 'display: flex; align-items: center; gap: 1em' : null);
        if (loading) msg.appendChild(el('div', null, 'ui active small inline loader'));
        msg.appendChild(el('div', text));
        box.appendChild(msg);
    };

    const openCompare = async () => {
        show('eo-newsw', false);
        show('eo-compare');
        show('eo-compare-result', false);
        compareStatus('Lade die Runs deines lokalen GMT …', 'ui message', true);
        let data;
        try {
            data = await agent('/local-runs?' + query());
        } catch (err) {
            compareStatus('Lokale Runs konnten nicht geladen werden: ' + err.message, 'ui negative message');
            return;
        }
        const runs = data.runs || [];
        const sel = $id('eo-run');
        sel.innerHTML = '';
        if (!runs.length) {
            compareStatus('Dein lokales GMT hat noch keine abgeschlossenen Runs. Unten kannst du ein Szenario lokal messen.', 'ui warning message');
            loadLocalScenarios();
            return;
        }
        const ph = el('option', `– Run wählen (${runs.length}, ★ = passt zu dieser Kategorie) –`); ph.value = ''; sel.appendChild(ph);
        const add = (parent, r) => {
            const date = (r.created_at || '').slice(0, 16).replace('T', ' ');
            const o = el('option', `${r.suggested ? '★ ' : ''}${r.name || r.run_id} · ${r.filename || ''} · ${date}`);
            o.value = r.run_id;
            parent.appendChild(o);
        };
        const sug = runs.filter(r => r.suggested), rest = runs.filter(r => !r.suggested);
        if (sug.length) { const g = el('optgroup'); g.label = 'Passend zur Kategorie'; sug.forEach(r => add(g, r)); sel.appendChild(g); }
        if (rest.length) { const g = el('optgroup'); g.label = sug.length ? 'Weitere Runs' : 'Runs'; rest.forEach(r => add(g, r)); sel.appendChild(g); }
        const ref = $id('eo-reference');
        ref.innerHTML = '';
        const auto = el('option', 'automatisch erkennen'); auto.value = ''; ref.appendChild(auto);
        const cat = categories.find(c => c.category === $id('eo-category').value);
        ((cat && cat.software) || []).forEach(sw => { const o = el('option', sw); o.value = sw; ref.appendChild(o); });
        compareStatus(sug.length ? `${sug.length} Run(s) passen zu „${$id('eo-category').value}“ (gleiche Szenario-Datei oder Software im Namen).`
            : 'Kein Run passt erkennbar zu dieser Kategorie. Du kannst trotzdem einen wählen und die Software rechts selbst angeben – oder unten ein Szenario lokal messen.');
        loadLocalScenarios();
    };

    const runCompare = async () => {
        const run = $id('eo-run').value;
        show('eo-compare-result', false);
        if (!run) return;
        compareStatus('Vergleiche deinen Run mit Energy ID … (beim ersten Mal wird der Run aus deinem lokalen GMT geholt, das kann einige Sekunden dauern)', 'ui message', true);
        const p = new URLSearchParams(query());
        p.set('run', run);
        if ($id('eo-reference').value) p.set('reference', $id('eo-reference').value);
        try {
            comparison = await agent('/category/compare?' + p.toString());
        } catch (err) {
            compareStatus('Vergleich fehlgeschlagen: ' + err.message, 'ui negative message');
            return;
        }
        if (run !== $id('eo-run').value) return;
        compareStatus('');
        renderCompare();
    };

    const renderCompare = () => {
        const c = comparison;
        if (!c.reference_software) {
            const sugg = c.suggested_categories || [];
            const box = $id('eo-compare-status');
            box.innerHTML = '';
            const msg = el('div', null, 'ui warning message');
            if (sugg.length) {
                msg.appendChild(el('p', `In „${$id('eo-category').value}“ kommt keine Software dieses Runs vor. Der Run passt zu:`));
                sugg.forEach(sg => {
                    const b = el('button', `Zu „${sg.category}“ wechseln (${sg.software.join(', ')})`, 'ui small teal button', 'margin: 0.2em 0.4em 0.2em 0');
                    b.addEventListener('click', () => switchCategory(sg.category, sg.machine_id, $id('eo-run').value));
                    msg.appendChild(b);
                });
                msg.appendChild(el('p', 'Oder rechts bei „entspricht in Energy ID“ selbst eine Software wählen.', null, 'margin-top: 0.6em'));
            } else {
                msg.appendChild(el('p', 'Welche Software der Run gemessen hat, ließ sich nicht erkennen, und keine Energy-ID-Kategorie passt erkennbar. Bitte rechts „entspricht in Energy ID“ wählen.'));
            }
            box.appendChild(msg);
            return;
        }
        if (!$id('eo-reference').value) {
            // show the guess without triggering a new request
            $id('eo-reference').options[0].textContent = `automatisch: ${c.reference_software}`;
        }
        if (!c.tasks.length) {
            compareStatus(`Für ${c.reference_software} wurde keine Phase und kein Schritt gefunden, die zum lokalen Run passen.`, 'ui warning message');
            return;
        }
        show('eo-compare-result');
        const k = c.scale_factor_stats;
        const quality = !k ? null : (k.n < 2 ? ['nur ein Wert', 'grey'] : k.spread < 1.5 ? ['stimmig', 'green'] : k.spread < 3 ? ['grob', 'orange'] : ['uneinheitlich', 'red']);
        const sum = $id('eo-compare-summary');
        sum.innerHTML = '';
        const p1 = el('p');
        p1.appendChild(el('b', 'Referenz: '));
        const reason = c.reference_reason === 'same scenario file' ? 'gleiche Szenario-Datei'
            : c.reference_reason === 'given' ? 'von dir gewählt'
            : 'erkannt am Namen' + ((c.reference_reason || '').match(/'(.+)'/) ? ` „${c.reference_reason.match(/'(.+)'/)[1]}“` : '');
        p1.appendChild(document.createTextNode(`${c.reference_software} (${reason}). `
            + `Lokaler Run „${c.local_run.name}“ (${c.local_run.filename || '?'}).`));
        sum.appendChild(p1);
        const p2 = el('p');
        p2.appendChild(el('b', 'Messart: '));
        p2.appendChild(document.createTextNode(`lokal ${SCOPE(c.local_run.energy_scope)}, Energy ID ${SCOPE('psu_ac')}.`));
        sum.appendChild(p2);
        if (k) {
            const p3 = el('p');
            p3.appendChild(el('b', 'Umrechnungsfaktor lokal / Energy ID: '));
            p3.appendChild(document.createTextNode(`${num(k.median, 2)} (Median, ${num(k.min, 2)} bis ${num(k.max, 2)}, ${k.n} Werte) `));
            if (quality) p3.appendChild(el('span', quality[0], `ui tiny ${quality[1]} label`));
            p3.appendChild(document.createTextNode(` – dein Run braucht für dieselbe Arbeit etwa das ${num(k.median, 2)}-Fache der Energy-ID-Messung.`));
            sum.appendChild(p3);
        }
        if (!c.scenario_match) sum.appendChild(el('p', 'Hinweis: Kein Energy-ID-Run nutzt exakt deine Szenario-Datei; zugeordnet wurde über Phasen- und Schrittnamen.', 'eo-warn'));

        const table = $id('eo-compare-table');
        table.innerHTML = '';
        const head = ['Aufgabe in Energy ID', 'lokal: Phase / Schritt', 'lokal [J]', `${c.reference_software} in Energy ID [J]`, 'Faktor', 'Rang', 'Sparsamste Alternative (hochgerechnet)', 'Zuordnung'];
        const thead = el('thead'), hr = el('tr');
        head.forEach((h, i) => hr.appendChild(el('th', h, [2, 3, 4, 5].includes(i) ? 'num' : null)));
        thead.appendChild(hr); table.appendChild(thead);
        const tbody = el('tbody');
        const order = {task: 0, boot_runtime: 1, boot: 2, installation: 3, flow: 4};
        const tasks = [...c.tasks].sort((a, b) => (a.indirect ? 1 : 0) - (b.indirect ? 1 : 0) || (order[a.lifecycle] ?? 5) - (order[b.lifecycle] ?? 5));
        tasks.forEach((t, i) => {
            const tr = el('tr', null, t.indirect ? 'eo-indirect' : null);
            const td = (v, cls) => tr.appendChild(el('td', v, cls));
            td(t.task);
            td(t.local_phase);
            td(num(t.local.energy_j, 1), 'num');
            td(t.energy_id_reference ? num(t.energy_id_reference.energy_j, 1) : '–', 'num');
            td(num(t.scale_factor, 2), 'num');
            td(t.reference_rank ? `${t.reference_rank} / ${t.n_comparable}` : (t.n_comparable ? '–' : 'nicht vergleichbar'), 'num');
            const best = (t.alternatives || []).find(a => !a.is_reference && !a.suspicious_low);
            if (best) {
                const local = t.local.energy_j;
                const delta = (best.projected_local_energy_j / local - 1) * 100;
                td(`${best.software}: ~${num(best.projected_local_energy_j, 0)} J (${delta >= 0 ? '+' : ''}${num(delta, 0)} %)`);
            } else td('–');
            td(t.indirect ? 'indirekt (mittlerer Faktor)' : t.match.replace('same phase', 'gleiche Phase').replace('same step name', 'gleicher Schrittname')
                .replace(/same role '(\w+)'/, 'gleiche Rolle ($1)').replace('similar name', 'ähnlicher Name'));
            tr.addEventListener('click', () => {
                [...tbody.children].forEach(x => x.classList.remove('eo-selected'));
                tr.classList.add('eo-selected');
                renderCompareChart(t);
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        // preselect the most informative row: a direct step/task with alternatives
        let pick = tasks.findIndex(t => !t.indirect && (t.alternatives || []).length > 1);
        if (pick < 0) pick = tasks.findIndex(t => (t.alternatives || []).length > 1);
        if (pick < 0) pick = 0;
        tbody.children[pick].classList.add('eo-selected');
        renderCompareChart(tasks[pick]);

        const notes = $id('eo-compare-notes');
        notes.innerHTML = '';
        (c.whole_runtime_not_compared || []).slice(0, 1).forEach(w => {
            notes.appendChild(el('p', `Der Gesamtlauf ist nicht vergleichbar: Der Energy-ID-Run macht zusätzlich ${w.missing_local_steps.join(', ')}. `
                + 'Verglichen werden deshalb nur die einzelnen Schritte sowie Start und Installation.', 'eo-warn'));
        });
        if (c.unmatched_local_steps && c.unmatched_local_steps.length) {
            notes.appendChild(el('p', 'Ohne Gegenstück in Energy ID: ' + c.unmatched_local_steps.join(', ')));
        }
        notes.appendChild(el('p', 'Hochgerechnet = Energy-ID-Wert der Alternative × Umrechnungsfaktor. Das setzt voraus, dass die Verhältnisse zwischen den Programmen auf deinem Rechner ähnlich sind wie auf der Energy-ID-Maschine – eine grobe Orientierung, keine Messung. Zum Bestätigen: die Alternative lokal mit demselben Szenario messen.'));
    };

    const switchCategory = async (category, machineId, runId) => {
        $id('eo-category').value = category;
        fillMachines(String(machineId));
        await load();
        await openCompare();
        if ([...$id('eo-run').options].some(o => o.value === runId)) {
            $id('eo-run').value = runId;
            await runCompare();
        }
    };

    // ---------- start a local run of an Energy-ID scenario ----------
    let scenarios = [];
    let lrTimer = null;
    const minutes = (s) => s == null ? '?' : (s < 90 ? `${Math.round(s)} s` : `${num(s / 60, 0)} min`);

    const loadLocalScenarios = async () => {
        if (!(agentInfo.features || []).includes('local_run')) return;
        show('eo-localrun');
        try {
            scenarios = (await agent('/local-scenarios?' + query())).scenarios || [];
        } catch (err) {
            $id('eo-lr-hint').textContent = 'Szenarien konnten nicht geladen werden: ' + err.message;
            return;
        }
        const sel = $id('eo-lr-scenario');
        sel.innerHTML = '';
        const bySw = new Map();
        scenarios.forEach(sc => { if (!bySw.has(sc.software)) bySw.set(sc.software, []); bySw.get(sc.software).push(sc); });
        bySw.forEach((items, sw) => {
            const g = el('optgroup'); g.label = sw;
            items.forEach(sc => {
                const o = el('option', `${sw} · ${sc.tasks.join(', ')} · ${sc.filename}`);
                o.value = sc.id; g.appendChild(o);
            });
            sel.appendChild(g);
        });
        // preselect the reference software of the current comparison, if any
        const ref = comparison && comparison.reference_software;
        const pre = scenarios.find(sc => sc.software === ref) || scenarios[0];
        if (pre) sel.value = String(pre.id);
        fillSources();
        checkLocalRun();
    };

    const currentScenario = () => scenarios.find(sc => String(sc.id) === $id('eo-lr-scenario').value);

    const fillSources = () => {
        const sc = currentScenario();
        const sel = $id('eo-lr-source');
        sel.innerHTML = '';
        (sc ? sc.sources : []).forEach((src, i) => { const o = el('option', src.label); o.value = i; sel.appendChild(o); });
        updateRunHint();
    };

    const updateRunHint = () => {
        const sc = currentScenario();
        const hint = $id('eo-lr-hint');
        hint.innerHTML = '';
        if (!sc) return;
        if (!sc.sources.length) {
            hint.appendChild(el('span', 'Für dieses Szenario wurde keine Quelle gefunden.', 'eo-warn'));
            $id('eo-lr-start').disabled = true;
            return;
        }
        $id('eo-lr-start').disabled = false;
        const src = sc.sources[Number($id('eo-lr-source').value) || 0];
        hint.appendChild(document.createTextNode(
            `Laufzeit in Energy ID: ${minutes(sc.runtime_s)} für den Benchmark, dazu kommen etwa 3–5 min für Baseline, Installation, Start und Idle. `
            + 'Docker Desktop muss laufen; während der Messung den Rechner möglichst nicht benutzen, sonst misst du deine eigene Arbeit mit.'));
        if (src && src.kind === 'git') {
            hint.appendChild(el('span', 'Das Original vom Cluster kann mehr Ressourcen verlangen, als dein Rechner hat (z. B. Speicherlimits der Container). '
                + 'Wenn du eine angepasste lokale Kopie hast, lege sie neben den GMT-Ordner (Name beginnt mit dem Repository-Namen).', 'eo-warn'));
        }
    };

    const startLocalRun = async () => {
        const sc = currentScenario();
        if (!sc) return;
        const p = new URLSearchParams(query());
        p.set('scenario', sc.id);
        p.set('source', $id('eo-lr-source').value || '0');
        $id('eo-lr-start').classList.add('loading');
        try {
            const st = await agent('/local-run/start?' + p.toString(), 'POST');
            renderLocalRun(st);
        } catch (err) {
            $id('eo-lr-hint').appendChild(el('span', 'Start fehlgeschlagen: ' + err.message, 'eo-warn'));
        } finally {
            $id('eo-lr-start').classList.remove('loading');
        }
    };

    const stopLocalRun = async () => {
        $id('eo-lr-stop').classList.add('loading');
        try { renderLocalRun(await agent('/local-run/stop', 'POST')); } catch (err) { /* status poll shows it */ }
        $id('eo-lr-stop').classList.remove('loading');
    };

    const checkLocalRun = async () => {
        try { renderLocalRun(await agent('/local-run/status')); } catch (err) { /* agent restarted */ }
    };

    const renderLocalRun = (st) => {
        clearTimeout(lrTimer);
        if (st && st.kind === 'new_software') st = {state: 'idle'};  // shown in "Neues Programm testen"
        const active = st && st.state !== 'idle';
        show('eo-localrun-form', !active || st.state !== 'running');
        show('eo-lr-progress', active);
        if (!active) return;
        const running = st.state === 'running';
        show('eo-lr-loader', running);
        show('eo-lr-stop', running);
        const state = $id('eo-lr-state');
        state.innerHTML = '';
        const what = `${st.software} · ${st.filename}`;
        if (running) {
            state.appendChild(el('b', 'Messung läuft: '));
            state.appendChild(document.createTextNode(`${what} – seit ${minutes(st.elapsed_s)} (${st.source}${st.custom_settings ? ', eigene Messeinstellungen' : ''})`));
        } else if (st.state === 'finished') {
            state.appendChild(el('b', st.run_id ? 'Fertig. ' : 'Fertig, Run wird gesucht … '));
            state.appendChild(document.createTextNode(`${what} nach ${minutes(st.elapsed_s)}.`));
        } else {
            state.appendChild(el('b', st.state === 'stopped' ? 'Abgebrochen. ' : 'Fehlgeschlagen. ', null, 'color: #db2828'));
            state.appendChild(document.createTextNode(`${what} (Exit-Code ${st.exit_code}).`));
            if (st.error && st.error.message) {
                const em = el('div', null, null, 'margin-top: 0.4em');
                em.appendChild(el('b', 'GMT meldet: '));
                em.appendChild(document.createTextNode(st.error.message));
                if (/sampling rate/i.test(st.error.message)) {
                    em.appendChild(el('div', 'Ein Messfühler hat seinen Takt nicht gehalten (oft bei knappem Arbeitsspeicher oder Last nebenbei). '
                        + 'Abhilfe: Programme schließen und erneut messen, oder den genannten Provider in config.yml abschalten bzw. seine sampling_rate erhöhen.',
                        null, 'color: #666; margin-top: 0.2em'));
                }
                if (st.error.link) {
                    const a = el('a', 'Fehlgeschlagenen Run im Dashboard öffnen', null, 'display: inline-block; margin-top: 0.2em');
                    a.href = st.error.link; a.target = '_blank'; a.rel = 'noopener noreferrer';
                    em.appendChild(a);
                }
                state.appendChild(em);
            } else {
                state.appendChild(document.createTextNode(' Siehe Log unten.'));
            }
        }
        const logBox = $id('eo-lr-log');
        const atBottom = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 5;
        logBox.textContent = (st.log_tail || []).join('\n');
        if (atBottom) logBox.scrollTop = logBox.scrollHeight;
        if (running || (st.state === 'finished' && !st.run_id)) {
            lrTimer = setTimeout(checkLocalRun, 5000);
        } else if (st.state === 'finished' && st.run_id && st.run_id !== lastAutoCompared) {
            lastAutoCompared = st.run_id;
            autoCompare(st.run_id, st.software);
        }
    };
    let lastAutoCompared = null;

    const autoCompare = async (runId, software) => {
        await openCompare();
        if ([...$id('eo-run').options].some(o => o.value === runId)) {
            $id('eo-run').value = runId;
            if ([...$id('eo-reference').options].some(o => o.value === software)) $id('eo-reference').value = software;
            await runCompare();
        }
    };

    // ---------- measurement settings for runs started here (config override, config.yml stays as it is) ----------
    let runSettings = null;
    const PROVIDER_HELP = {
        cpu_energy_rapl_emi_component: 'CPU-Energie (RAPL über EMI) – die eigentliche Energiemessung',
        cpu_energy_rapl_scaphandre_component: 'CPU-Energie (RAPL über Scaphandre-Treiber)',
        cpu_utilization_win32_system: 'CPU-Last gesamt – nötig für die PSU-Schätzung (xgboost)',
        cpu_utilization_ntapi_core: 'CPU-Last je Kern – nur fürs Energiemodell nötig',
        psu_energy_ac_xgboost_machine: 'Schätzung der Gesamtleistung (Modell, keine Messung)',
        carbon_intensity_static_machine: 'feste CO₂-Intensität des Stroms',
    };

    // one settings panel, shown in the local-run area or in "Neues Programm testen" (both use the same saved settings)
    const toggleSettings = (slotId) => {
        const panel = $id('eo-lr-settings');
        const here = panel.parentNode && panel.parentNode.id === slotId;
        const open = !(here && panel.style.display !== 'none');
        if (!here) $id(slotId).appendChild(panel);
        show('eo-lr-settings', open);
        if (open) loadSettings(true);
    };

    const loadSettings = async (render) => {
        try { runSettings = await agent('/run-settings'); } catch (err) { return; }
        ['eo-lr-settings-badge', 'eo-ns-settings-badge'].forEach(id => {
            const badge = $id(id);
            badge.innerHTML = '';
            if (runSettings.custom) badge.appendChild(el('span', 'eigene Messeinstellungen aktiv', 'ui small orange basic label'));
        });
        if (render) renderSettings();
    };

    const renderSettings = () => {
        $id('eo-lr-settings-note').textContent = `Plattform: ${runSettings.platform}. ${runSettings.note}`;
        const table = $id('eo-lr-settings-table');
        table.innerHTML = '';
        const thead = el('thead'), hr = el('tr');
        ['an', 'Messfühler', 'Abtastrate [ms]', 'in config.yml', ''].forEach(h => hr.appendChild(el('th', h)));
        thead.appendChild(hr); table.appendChild(thead);
        const tbody = el('tbody');
        const rank = (p) => p.locked ? 2 : (p.config_enabled ? 0 : 1);
        [...runSettings.providers].sort((a, b) => rank(a) - rank(b)).forEach(p => {
            const tr = el('tr', null, p.changed ? 'eo-changed' : null);
            tr.dataset.name = p.name;
            const c1 = el('td'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!p.enabled; cb.className = 'eo-set-enabled';
            cb.disabled = !!p.locked;
            c1.appendChild(cb); tr.appendChild(c1);
            const c2 = el('td', null, null, p.locked ? 'opacity: 0.55' : null);
            c2.appendChild(el('div', p.name, 'eo-mono'));
            c2.appendChild(el('div', p.locked ? 'braucht weitere Angaben (z. B. Token, Hardware-Daten) – nur in config.yml aktivierbar'
                : (PROVIDER_HELP[p.name] || (p.section === 'common' ? 'plattformübergreifend' : '')), null, 'color: #777; font-size: 0.9em'));
            tr.appendChild(c2);
            const c3 = el('td');
            if (!p.locked && (p.sampling_rate != null || p.config_sampling_rate != null)) {
                const inp = el('input'); inp.type = 'number'; inp.min = 10; inp.max = 10000; inp.step = 1;
                inp.value = p.sampling_rate ?? p.config_sampling_rate; inp.className = 'eo-set-rate';
                c3.appendChild(inp);
            } else c3.appendChild(el('span', '–', null, 'color: #999'));
            tr.appendChild(c3);
            tr.appendChild(el('td', p.config_enabled ? (p.config_sampling_rate != null ? `an, ${p.config_sampling_rate} ms` : 'an') : 'auskommentiert', null, 'color: #777'));
            tr.appendChild(el('td', p.changed ? 'geändert' : '', null, 'color: #f2711c'));
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        table.querySelectorAll('input').forEach(i => i.addEventListener('change', checkSettings));
        checkSettings();
    };

    const collectSettings = () => {
        const out = {};
        $id('eo-lr-settings-table').querySelectorAll('tbody tr').forEach(tr => {
            if (tr.querySelector('.eo-set-enabled').disabled) return;
            const rate = tr.querySelector('.eo-set-rate');
            out[tr.dataset.name] = {enabled: tr.querySelector('.eo-set-enabled').checked,
                                    sampling_rate: rate ? parseInt(rate.value, 10) : null};
        });
        return out;
    };

    const checkSettings = () => {
        const s = collectSettings();
        const warn = $id('eo-lr-settings-warn');
        warn.innerHTML = '';
        const msgs = [];
        if (s.psu_energy_ac_xgboost_machine && s.psu_energy_ac_xgboost_machine.enabled
            && s.cpu_utilization_win32_system && !s.cpu_utilization_win32_system.enabled) {
            msgs.push('Die PSU-Schätzung (xgboost) braucht die CPU-Last gesamt (cpu_utilization_win32_system).');
        }
        if (!Object.entries(s).some(([n, v]) => v.enabled && /_energy_/.test(n) && !/xgboost/.test(n))) {
            msgs.push('Kein echter Energie-Messfühler aktiv – der Run hätte nur geschätzte Energiewerte.');
        }
        Object.entries(s).forEach(([n, v]) => {
            if (v.enabled && v.sampling_rate != null && (isNaN(v.sampling_rate) || v.sampling_rate < 10 || v.sampling_rate > 10000)) {
                msgs.push(`${n}: Abtastrate muss zwischen 10 und 10000 ms liegen.`);
            }
        });
        msgs.forEach(m => warn.appendChild(el('div', m, 'eo-warn', 'margin-bottom: 0.4em')));
        $id('eo-lr-settings-save').disabled = msgs.some(m => /zwischen 10/.test(m));
    };

    const saveSettings = async (reset = false) => {
        const msg = $id('eo-lr-settings-msg');
        msg.textContent = '';
        try {
            runSettings = await agent('/run-settings', 'POST', reset === true ? {} : collectSettings());
            renderSettings();
            await loadSettings(false);
            msg.textContent = reset === true ? 'Zurückgesetzt: es gilt wieder die config.yml.' : 'Gespeichert – gilt ab dem nächsten Run von dieser Seite.';
        } catch (err) {
            msg.textContent = 'Speichern fehlgeschlagen: ' + err.message;
        }
    };

    // ---------- "Neues Programm testen" (Compression Tools) ----------
    let nsTemplates = null, nsTimer = null, nsResult = null;
    const NS_FIELDS = {name: 'eo-ns-name', package: 'eo-ns-package', ext: 'eo-ns-ext', compress: 'eo-ns-compress', decompress: 'eo-ns-decompress'};

    const fillNsForm = (ex) => { Object.entries(NS_FIELDS).forEach(([k, id]) => { $id(id).value = (ex && ex[k]) || ''; }); };

    const applyNsPick = () => {
        const v = $id('eo-ns-pick').value;
        const custom = v === '__custom__';
        const item = custom ? null : (nsTemplates.catalog || [])[Number(v)];
        fillNsForm(item);
        Object.values(NS_FIELDS).forEach(id => { $id(id).readOnly = !custom; });
        $id('eo-ns-details').open = custom;
        $id('eo-ns-details-summary').textContent = custom ? 'Eigene Eingabe' : 'Befehle anzeigen';
        if (item) $id('eo-ns-ref').value = item.reference;
        const note = $id('eo-ns-note');
        note.innerHTML = '';
        if (item) {
            note.appendChild(el('b', item.name + ': '));
            note.appendChild(document.createTextNode(item.note + '. '));
            note.appendChild(document.createTextNode(item.group === 'setting'
                ? `Energy ID misst ${item.reference} nur mit der Standardeinstellung; hier wird diese Einstellung direkt mit dem Standard verglichen.`
                : `Verglichen mit ${item.reference}${item.ext === ({gzip: 'gz', bzip2: 'bz2', xz: 'xz', lzip: 'lz'})[item.reference] ? ' (gleiches Dateiformat)' : ''}.`));
        } else {
            note.textContent = 'Für ein Programm, das nicht in der Liste steht: Paket aus Fedora 44 und die beiden Befehle angeben.';
        }
    };

    const openNewSoftware = async () => {
        show('eo-compare', false);
        show('eo-newsw');
        try { nsTemplates = await agent('/new-software/templates?' + query()); } catch (err) { nsTemplates = null; }
        if (!nsTemplates || !nsTemplates.supported) {
            $id('eo-ns-hint').textContent = (nsTemplates && nsTemplates.reason) || 'Nicht verfügbar.';
            return;
        }
        const ref = $id('eo-ns-ref');
        ref.innerHTML = '';
        nsTemplates.references.forEach(r => { const o = el('option', r); o.value = r; ref.appendChild(o); });
        ref.value = nsTemplates.default_reference;
        const pick = $id('eo-ns-pick');
        if (!pick.options.length) {
            const groups = [['new', 'Neue Programme (nicht in Energy ID)'], ['setting', 'Andere Einstellungen von Programmen aus Energy ID']];
            groups.forEach(([g, label]) => {
                const og = el('optgroup'); og.label = label;
                (nsTemplates.catalog || []).forEach((it, i) => {
                    if (it.group !== g) return;
                    const o = el('option', `${it.name}  –  ${it.note}`); o.value = i; og.appendChild(o);
                });
                pick.appendChild(og);
            });
            const og = el('optgroup'); og.label = 'Nicht in der Liste';
            const o = el('option', 'Eigene Eingabe …'); o.value = '__custom__'; og.appendChild(o);
            pick.appendChild(og);
            pick.value = '0';
        }
        applyNsPick();
        $id('eo-ns-hint').textContent = 'Gemessen werden zwei Runs direkt nacheinander, erst die Referenz, dann das gewählte Programm, '
            + 'zusammen etwa 6–10 Minuten. Die Dateigröße nach dem Komprimieren wird mitgemessen, daraus ergibt sich die Kompressionsrate.';
        await checkNsRun();
    };

    const checkNsRun = async () => {
        let st = null;
        try { st = await agent('/local-run/status'); } catch (err) { return; }
        if (st && st.kind === 'new_software' && st.state !== 'idle') renderNsRun(st);
        else loadNsResult(false);
    };

    const startNewSoftware = async () => {
        const body = {reference: $id('eo-ns-ref').value};
        Object.entries(NS_FIELDS).forEach(([k, id]) => { body[k] = $id(id).value.trim(); });
        $id('eo-ns-msg').textContent = '';
        $id('eo-ns-start').classList.add('loading');
        try {
            renderNsRun(await agent('/new-software/start?' + query(), 'POST', body));
        } catch (err) {
            $id('eo-ns-msg').textContent = 'Start nicht möglich: ' + err.message;
        } finally {
            $id('eo-ns-start').classList.remove('loading');
        }
    };

    const renderNsRun = (st) => {
        clearTimeout(nsTimer);
        const running = st.state === 'running';
        show('eo-newsw-form', !running);
        show('eo-ns-progress', st.state !== 'idle');
        show('eo-ns-loader', running);
        show('eo-ns-stop', running);
        const state = $id('eo-ns-state');
        state.innerHTML = '';
        if (running) {
            state.appendChild(el('b', 'Messung läuft: '));
            state.appendChild(document.createTextNode(`${st.software} – seit ${minutes(st.elapsed_s)}${st.custom_settings ? ' (eigene Messeinstellungen)' : ''}`));
        } else if (st.state === 'finished') {
            state.appendChild(el('b', 'Fertig. '));
            state.appendChild(document.createTextNode(`Beide Runs nach ${minutes(st.elapsed_s)} – Auswertung folgt …`));
        } else if (st.state === 'failed' || st.state === 'stopped') {
            state.appendChild(el('b', st.state === 'stopped' ? 'Abgebrochen. ' : 'Fehlgeschlagen. ', null, 'color: #db2828'));
            if (st.error && st.error.message) state.appendChild(document.createTextNode('GMT meldet: ' + st.error.message));
        }
        const logBox = $id('eo-ns-log');
        logBox.textContent = (st.log_tail || []).join('\n');
        logBox.scrollTop = logBox.scrollHeight;
        if (running || (st.state === 'finished' && Object.keys(st.run_ids || {}).length < (st.filenames || []).length)) {
            nsTimer = setTimeout(async () => { try { renderNsRun(await agent('/local-run/status')); } catch (e) { /* retry later */ } }, 5000);
        } else if (st.state === 'finished') {
            loadNsResult(true);
        }
    };

    const loadNsResult = async (afterRun) => {
        let r;
        try { r = await agent('/new-software/result?machine=' + encodeURIComponent($id('eo-machine').value || '13')); }
        catch (err) { if (afterRun) $id('eo-ns-state').textContent = 'Auswertung fehlgeschlagen: ' + err.message; return; }
        if (r.state !== 'done') return;
        nsResult = r;
        show('eo-ns-progress', false);
        show('eo-newsw-form');
        renderNsResult();
    };

    const renderNsResult = () => {
        const r = nsResult;
        show('eo-ns-result');
        const order = ['Compress 1 MB', 'Compress 10 MB', 'Compress 100 MB', 'Uncompress 1 MB', 'Uncompress 10 MB', 'Uncompress 100 MB'];
        const pos = (t) => order.includes(t.task) ? order.indexOf(t.task) : 50;
        const tasks = [...r.tasks].filter(t => order.includes(t.task) || /Start|Installation/.test(t.task))
            .sort((a, b) => pos(a) - pos(b));
        const main = tasks.find(t => t.task === 'Compress 100 MB') || tasks[0];
        const sum = $id('eo-ns-summary');
        sum.innerHTML = '';
        if (main) {
            const d = main.change_vs_reference_pct;
            const p = el('p');
            p.appendChild(document.createTextNode(`${r.new} braucht für „${main.task}“ `));
            p.appendChild(el('b', Math.abs(d) < 5 ? 'etwa gleich viel Energie' : `${num(Math.abs(d), 0)} % ${d < 0 ? 'weniger' : 'mehr'} Energie`,
                             Math.abs(d) < 5 ? null : (d < 0 ? 'eo-ns-better' : 'eo-ns-worse')));
            p.appendChild(document.createTextNode(` als ${r.reference} (beide auf deinem Rechner direkt nacheinander gemessen)`
                + (main.compression_ratio_new ? ` und komprimiert auf eine Rate von ${num(main.compression_ratio_new, 2)}` : '')
                + (main.compression_ratio_ref_local ? ` (${r.reference}: ${num(main.compression_ratio_ref_local, 2)})` : '') + '. '
                + `Hochgerechnet auf die Energy-ID-Maschine läge ${r.new} dort auf Platz ${main.rank_among_energy_id} von ${main.n_energy_id + 1}.`));
            sum.appendChild(p);
        }
        const table = $id('eo-ns-table');
        table.innerHTML = '';
        const head = ['Aufgabe', `${r.reference} lokal [J]`, `${r.new} lokal [J]`, 'Unterschied', `Rate ${r.new}`, 'Platz in Energy ID (hochgerechnet)'];
        const thead = el('thead'), hr = el('tr');
        head.forEach((h, i) => hr.appendChild(el('th', h, i > 0 ? 'num' : null)));
        thead.appendChild(hr); table.appendChild(thead);
        const tbody = el('tbody');
        tasks.forEach((t, i) => {
            const tr = el('tr');
            const td = (v, cls) => tr.appendChild(el('td', v, cls));
            td(t.task);
            td(num(t.local_ref_j, 1), 'num');
            td(num(t.local_new_j, 1), 'num');
            const d = t.change_vs_reference_pct;
            td(`${d > 0 ? '+' : ''}${num(d, 1)} %`, 'num ' + (Math.abs(d) < 5 ? '' : d < 0 ? 'eo-ns-better' : 'eo-ns-worse'));
            td(t.compression_ratio_new ? num(t.compression_ratio_new, 2) : '–', 'num');
            td(`${t.rank_among_energy_id} / ${t.n_energy_id + 1}`, 'num');
            tr.addEventListener('click', () => {
                [...tbody.children].forEach(x => x.classList.remove('eo-selected'));
                tr.classList.add('eo-selected');
                renderNsChart(t);
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        const pick = Math.max(0, tasks.indexOf(main));
        if (tbody.children[pick]) tbody.children[pick].classList.add('eo-selected');
        if (main) renderNsChart(main);
        renderNsRatio(tasks.find(t => t.task === 'Compress 100 MB'));
        const notes = $id('eo-ns-notes');
        notes.innerHTML = '';
        const k = r.scale_factor_stats;
        notes.appendChild(el('p', `Unterschiede unter 5 % sind Messrauschen. „Platz in Energy ID“ ist eine grobe Einordnung: deine Messung geteilt durch den Umrechnungsfaktor der Referenz`
            + (k ? ` (${num(k.median, 2)}, ${num(k.min, 2)} bis ${num(k.max, 2)})` : '') + `. Lokale Messart: ${SCOPE(r.local_energy_scope)}.`));
    };

    const renderNsChart = (t) => {
        $id('eo-ns-chart-head').textContent = `${t.task}: Energy ID und ${nsResult.new} (hochgerechnet)`;
        const rows = t.energy_id.map(a => ({software: a.software, value: a.energy_j, ref: a.is_reference}));
        rows.push({software: nsResult.new + ' (hochgerechnet)', value: t.new_eid_equivalent_j, isNew: true});
        rows.sort((a, b) => a.value - b.value);
        const vals = rows.map(r => r.value).filter(v => v > 0);
        const useLog = Math.max(...vals) / Math.min(...vals) > 40;
        $id('eo-ns-chart').style.height = Math.max(220, 26 * rows.length + 50) + 'px';
        const ch = chart('eo-ns-chart');
        ch.setOption({
            grid: {left: 150, right: 70, top: 6, bottom: 30},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, valueFormatter: (v) => num(v, 1) + ' J'},
            xAxis: useLog ? {type: 'log', axisLabel: {formatter: (v) => num(v, 0)}} : {type: 'value', axisLabel: {formatter: (v) => num(v, 0)}},
            yAxis: {type: 'category', inverse: true, data: rows.map(r => r.software), axisTick: {show: false},
                    axisLabel: {formatter: (v) => v.endsWith('(hochgerechnet)') ? `{n|${v}}` : v, rich: {n: {fontWeight: 'bold', color: '#00827c'}}}},
            series: [{type: 'bar', barWidth: 12, data: rows.map(r => ({value: r.value, itemStyle: r.isNew
                ? {color: 'rgba(0, 181, 173, 0.25)', borderColor: '#00b5ad', borderWidth: 2, borderType: 'dashed'}
                : {color: r.ref ? '#7a8b99' : '#c9d1d9'}})),
                label: {show: true, position: 'right', fontSize: 11, color: '#666', formatter: (p) => (rows[p.dataIndex].isNew ? '~' : '') + num(p.value, 0) + ' J'}}],
        });
    };

    const renderNsRatio = (t) => {
        const pts = t ? t.energy_id.filter(a => a.compression_ratio != null).map(a => ({name: a.software, x: a.energy_j, y: a.compression_ratio})) : [];
        const hasNew = t && t.compression_ratio_new != null && t.new_eid_equivalent_j;
        show('eo-ns-ratio-box', pts.length > 0 && hasNew);
        if (!pts.length || !hasNew) return;
        const ch = chart('eo-ns-ratio');
        const all = [...pts.map(p => ({...p, isNew: false})), {name: nsResult.new, x: t.new_eid_equivalent_j, y: t.compression_ratio_new, isNew: true}];
        ch.setOption({
            grid: {left: 60, right: 40, top: 20, bottom: 46},
            tooltip: {trigger: 'item', formatter: (p) => `<b>${echarts.format.encodeHTML(p.data.name)}</b><br>${num(p.data.value[0], 0)} J${p.data.isNew ? ' (hochgerechnet)' : ''}<br>Rate ${num(p.data.value[1], 2)}`},
            xAxis: {type: 'log', name: 'Energie [J] (log)', nameLocation: 'middle', nameGap: 28, axisLabel: {formatter: (v) => num(v, 0)}},
            yAxis: {type: 'value', name: 'Kompressionsrate', scale: true},
            series: [{type: 'line', symbol: 'circle', showSymbol: true, lineStyle: {opacity: 0}, emphasis: {lineStyle: {opacity: 0}},
                      data: all.map(p => ({name: p.name, isNew: p.isNew, value: [p.x, p.y], symbolSize: p.isNew ? 18 : 12,
                                           itemStyle: {color: p.isNew ? '#00b5ad' : '#9aa5b1'}})),
                      label: {show: true, position: 'right', formatter: (p) => p.data.name, color: '#555',
                              rich: {}, fontWeight: 'normal'}}],
        });
    };

    // compression ratio (or other quality measure) of the same task from the category bundle, if measured
    const qualityOf = (taskName, software) => {
        const t = (bundle && bundle.tasks || []).find(x => x.task === taskName);
        const e = t && t.software.find(x => x.software === software);
        return e && e.compression_ratio != null ? e.compression_ratio : null;
    };

    const renderCompareChart = (t) => {
        const alts = t.alternatives || [];
        const ref = comparison.reference_software;
        const head = $id('eo-compare-chart-head');
        head.innerHTML = '';
        if (alts.length <= 1) {
            head.textContent = `${t.task}: in Energy ID nicht vergleichbar (zu wenige Programme mit genau diesem Schritt)`;
            show('eo-compare-chart', false);
            return;
        }
        show('eo-compare-chart');
        head.appendChild(document.createTextNode(`${t.task}: Energy ID (Cluster) und hochgerechnet auf deinen Rechner`));
        const refEid = t.energy_id_reference ? t.energy_id_reference.energy_j : null;
        head.appendChild(el('div', t.indirect
            ? `Indirekt: ${ref} hat in Energy ID keinen Wert für diesen Schritt, deshalb wird mit dem mittleren Faktor ${num(t.scale_factor, 2)} gerechnet.`
            : `Faktor ${num(t.scale_factor, 2)} = deine Messung ${num(t.local.energy_j, 0)} J / ${ref} in Energy ID ${num(refEid, 0)} J. `
              + 'Hochgerechnet = Energy-ID-Wert × Faktor; die Verhältnisse zwischen den Programmen bleiben also die aus Energy ID.',
            'sub header', 'font-weight: normal; color: #666; font-size: 0.9em; margin-top: 0.2em'));

        const rows = alts.map(a => ({...a, ratio: qualityOf(t.task, a.software)}));
        if (t.indirect) rows.push({software: ref, is_reference: true, energy_id_energy_j: null,
                                   projected_local_energy_j: t.local.energy_j, ratio: null});
        rows.forEach(a => { if (a.is_reference) a.projected_local_energy_j = t.local.energy_j; });
        rows.sort((a, b) => a.projected_local_energy_j - b.projected_local_energy_j);
        const hasRatio = rows.some(a => a.ratio != null);
        const label = (a) => (a.suspicious_low ? '⚠ ' : '') + a.software + (a.is_reference ? ' (dein Run)' : '')
            + (a.ratio != null ? `  · Rate ${num(a.ratio, 2)}` : '');
        $id('eo-compare-chart').style.height = Math.max(260, 52 * rows.length + 90) + 'px';
        const ch = chart('eo-compare-chart');
        ch.setOption({
            grid: {left: hasRatio ? 230 : 190, right: 90, top: 40, bottom: 40},
            legend: {top: 0, data: ['Energy ID (Cluster, gemessen)', 'Dein Rechner (türkis: gemessen, sonst hochgerechnet)']},
            tooltip: {trigger: 'axis', axisPointer: {type: 'shadow'}, formatter: (p) => {
                const a = rows[p[0].dataIndex];
                let txt = `<b>${echarts.format.encodeHTML(a.software)}</b>`;
                if (a.energy_id_energy_j != null) txt += `<br>Energy ID (Cluster): ${num(a.energy_id_energy_j, 1)} J`;
                txt += a.is_reference ? `<br>deine Messung: ${num(a.projected_local_energy_j, 1)} J`
                                      : `<br>hochgerechnet: ~${num(a.projected_local_energy_j, 1)} J`;
                if (a.ratio != null) txt += `<br>Kompressionsrate: ${num(a.ratio, 2)}`;
                if (a.suspicious_low) txt += '<br><b style="color:#f2711c">auffällig niedrig – Energy-ID-Run prüfen (Schritt evtl. fehlgeschlagen)</b>';
                return txt;
            }},
            xAxis: {type: 'value', name: 'J', axisLabel: {formatter: (v) => num(v, 0)}},
            yAxis: {type: 'category', inverse: true, data: rows.map(label)},
            series: [
                {name: 'Energy ID (Cluster, gemessen)', type: 'bar', barGap: '10%', itemStyle: {color: '#c8c8c8'},
                 data: rows.map(a => ({value: a.energy_id_energy_j, itemStyle: {color: a.is_reference ? '#7a7a7a' : '#c8c8c8'}})),
                 label: {show: true, position: 'right', color: '#888', formatter: (p) => p.value == null ? '' : num(p.value, 0) + ' J'}},
                {name: 'Dein Rechner (türkis: gemessen, sonst hochgerechnet)', type: 'bar', itemStyle: {color: '#00b5ad'},
                 data: rows.map(a => ({value: a.projected_local_energy_j,
                     itemStyle: {color: a.is_reference ? '#00b5ad' : a.suspicious_low ? GREY : (a.projected_local_energy_j < t.local.energy_j ? GOOD : BAD)}})),
                 label: {show: true, position: 'right', formatter: (p) => rows[p.dataIndex].is_reference
                     ? num(p.value, 0) + ' J (gemessen)' : '~' + num(p.value, 0) + ' J'}},
            ],
        });
    };

    document.addEventListener('DOMContentLoaded', init);
})();
