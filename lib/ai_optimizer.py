"""
KI-Modul (HTW Berlin, CASO AP3): evidence-backed energy optimizations for a GMT run.

Pipeline: gmt_bundle.py computes every number from the GMT API into a compact bundle.json,
an LLM applies the rules of skills/gmt-energy-optimizer/SKILL.md to it and returns findings,
which are stored in the regular GMT `optimizations` table (shown in the dashboard).

The API key is never stored by GMT: it is read from an environment variable of the process
that runs the analysis (tools/ai_agent.py on the user's machine). config.yml only names the
variable. Nothing here is executed during normal runs unless GMT_AI_TRIGGER=1 is set.
"""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import requests

from lib.global_config import GlobalConfig

ROOT = Path(__file__).resolve().parent.parent
SKILL_DIR = ROOT / 'skills' / 'gmt-energy-optimizer'

DEFAULTS = {
    'provider': 'anthropic',              # anthropic | openai (any OpenAI-compatible API: NVIDIA NIM, Ollama, ...)
    'model': 'claude-sonnet-5-5',
    'base_url': None,                     # e.g. https://integrate.api.nvidia.com/v1 or http://localhost:11434/v1
    'api_key_env': 'ANTHROPIC_API_KEY',   # name of the environment variable, never the key itself
    'language': 'de',                     # language of titles and descriptions
    'max_tokens': 16000,                  # includes the reasoning tokens of thinking models
    'reasoning_effort': None,
    'fallback_models': [],                # tried in order when the model is overloaded (503/429)
    'retries': 3,                         # per model, with 10/30/60 s pause             # openai provider only, e.g. low for Gemini (faster answers)
    'timeout_s': 300,
    'cross_file': None,                   # optional cross_benchmark.json for DBMS-bench runs
    'digest_file': None,                  # optional energy_id_digest.json
    'cache_dir': '.gmt_cache',
    'energy_id_digest': 'energy_id_digest.json',  # Energy-ID digest for the category mode
    'category_reps': 1,                           # runs per task fetched for the noise estimate
}

# category specific data measured once (hardware independent), see skills/gmt-energy-optimizer/enrichment/
CATEGORY_BUNDLE_VERSION = '0.9'  # must match "bundle_version" of gmt_bundle.py category

ENRICHMENTS = {
    'compression tools': 'enrichment/compression/compression_ratios.json',
}

CRITICALITY = {'red', 'orange', 'yellow', 'green', 'blue'}


def settings():
    cfg = dict(DEFAULTS)
    cfg.update((GlobalConfig().config.get('ai_optimizer') or {}))
    return cfg


def api_key(cfg):
    env = cfg.get('api_key_env') or ''
    key = os.environ.get(env, '').strip().strip('"').strip("'").strip() if env else ''
    if key and (set(key) <= {'.'} or key.lower() in ('your-key', 'key', 'xxx', '<key>')):
        return None  # placeholder copied from the instructions
    return key or None


def ai_dir(cfg):
    """bundles and raw answers are kept next to the API cache (not in git) for checking a result"""
    d = ROOT / cfg['cache_dir'] / 'ai'
    d.mkdir(parents=True, exist_ok=True)
    return d


def build_bundle(run_id, cfg):
    """runs gmt_bundle.py against the GMT API this installation uses"""
    api_url = GlobalConfig().config['cluster']['api_url']
    out = ai_dir(cfg) / f'bundle_{run_id}.json'
    cmd = [sys.executable, str(SKILL_DIR / 'scripts' / 'gmt_bundle.py'),
           '--api', api_url, '--cache', str(ROOT / cfg['cache_dir']), '--pause', '0',
           'run', run_id, '--out', str(out)]
    for opt, key in (('--cross', 'cross_file'), ('--digest', 'digest_file')):
        if cfg.get(key) and (ROOT / cfg[key]).exists():
            cmd += [opt, str(ROOT / cfg[key])]
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=900, check=False)
    if proc.returncode != 0 or not out.exists():
        out_txt = (proc.stderr or proc.stdout or '').strip().splitlines()
        print('\n'.join(out_txt[-30:]), flush=True)  # full context in the agent window
        raise RuntimeError(f"gmt_bundle.py failed: {' | '.join(out_txt[-2:])[:400]}")  # the actual error for the button
    return json.loads(out.read_text(encoding='utf-8'))


def _gmt_bundle(args, timeout=1800):
    api_cache = ROOT / settings()['cache_dir']
    cmd = [sys.executable, str(SKILL_DIR / 'scripts' / 'gmt_bundle.py'), '--cache', str(api_cache), '--pause', '0.1'] + args
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=timeout, check=False)
    if proc.returncode != 0:
        lines = (proc.stderr or proc.stdout or '').strip().splitlines()
        print('\n'.join(lines[-30:]), flush=True)
        raise RuntimeError(f"gmt_bundle.py failed: {' | '.join(lines[-2:])[:400]}")
    return proc


def _slug(text):
    return re.sub(r'[^a-z0-9]+', '_', text.lower()).strip('_')


def list_categories(refresh=False):
    """Energy-ID categories (from the digest) for the Energy Optimizer page"""
    cfg = settings()
    digest = ROOT / cfg['energy_id_digest']
    if not digest.exists():
        raise RuntimeError(f"Energy-ID digest not found: {digest}. Build it once with: "
                           "python skills/gmt-energy-optimizer/scripts/gmt_bundle.py digest --out energy_id_digest.json")
    out = ai_dir(cfg) / 'categories.json'
    if refresh or not out.exists() or out.stat().st_mtime < digest.stat().st_mtime:
        _gmt_bundle(['categories', '--digest', str(digest), '--out', str(out)], timeout=300)
    return json.loads(out.read_text(encoding='utf-8'))


def category_paths(name, machine_id):
    cfg = settings()
    base = f"category_{_slug(name)}" + (f"_m{machine_id}" if machine_id is not None else '')
    return ai_dir(cfg) / f'{base}.json', ai_dir(cfg) / f'{base}_findings.json'


def _valid_enrichment(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        return isinstance(data, dict) and bool(data.get('tools'))
    except (OSError, ValueError):
        return False


def build_category_bundle(name, machine_id=None, refresh=False):
    """category comparison from Energy ID (public GMT API, cached); built once, then served from file"""
    cfg = settings()
    bundle_path, _ = category_paths(name, machine_id)
    enrich_rel = ENRICHMENTS.get(name.lower())
    enrich = SKILL_DIR / enrich_rel if enrich_rel else None
    if enrich is not None and not _valid_enrichment(enrich):
        enrich = None  # not measured yet, or a measurement is still writing the file
    stale = (enrich is not None and bundle_path.exists()
             and bundle_path.stat().st_mtime < enrich.stat().st_mtime)
    if bundle_path.exists() and not stale:
        try:  # bundles of an older gmt_bundle.py version are rebuilt (e.g. without the phase comparisons)
            stale = json.loads(bundle_path.read_text(encoding='utf-8')).get('bundle_version') != CATEGORY_BUNDLE_VERSION
        except ValueError:
            stale = True
    if refresh or stale or not bundle_path.exists():
        args = ['category', name, '--digest', str(ROOT / cfg['energy_id_digest']),
                '--reps', str(cfg['category_reps']), '--out', str(bundle_path)]
        if machine_id is not None:
            args += ['--machine-id', str(machine_id)]
        if enrich is not None:
            args += ['--enrichment', str(enrich)]
        log(f'building category bundle "{name}" (machine {machine_id or "all"}) ...')
        _gmt_bundle(args)
    bundle = json.loads(bundle_path.read_text(encoding='utf-8'))
    bundle['enrichment_expected'] = enrich_rel is not None
    bundle['enrichment_missing'] = enrich_rel is not None and 'enrichment' not in bundle
    return bundle


def analyze_category(name, machine_id=None):
    """category bundle -> LLM (SKILL.md, Section 8) -> findings, stored next to the bundle"""
    cfg = settings()
    key = api_key(cfg)
    if key is None and 'localhost' not in str(cfg.get('base_url')):
        raise RuntimeError(f"no API key: set the environment variable {cfg['api_key_env']} for the process that runs "
                           'tools/ai_agent.py (the key is never stored by GMT)')
    bundle = build_category_bundle(name, machine_id)
    slim = dict(bundle)
    slim.pop('enrichment', None)  # raw sizes are already applied to the tasks
    _, findings_path = category_paths(name, machine_id)
    raw = findings_path.with_suffix('.txt')
    findings, info = _ask_until_parsed(slim, cfg, key, 'category', raw)
    result = {'category': bundle.get('category'), 'machine_id': machine_id,
              'generated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
              'model': info['model'], 'seconds': info['seconds'], 'findings': findings}
    findings_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding='utf-8')
    return result


def local_api_url():
    return GlobalConfig().config['cluster']['api_url'].rstrip('/')


def list_local_runs(name=None, machine_id=None, limit=50):  # the GMT API accepts at most 50
    """finished runs of the local GMT (newest first); runs whose scenario file or name matches the category
    are marked as suggested"""
    r = requests.get(local_api_url() + '/v2/runs', params={'limit': limit, 'failed': 'false'}, timeout=30)
    if r.status_code == 204:
        return {'runs': []}
    r.raise_for_status()
    rows = r.json().get('data') or []
    scenario_files, software = set(), set()
    if name:
        try:
            bundle = build_category_bundle(name, machine_id)
            for t in bundle.get('tasks', []):
                for e in t['software']:
                    if e.get('filename'):
                        scenario_files.add(e['filename'].replace('\\', '/').lower())
                    software.add(e['software'].lower())
        except Exception:  # pylint: disable=broad-except
            pass
    runs = []
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) < 7:
            continue
        end = row[10] if len(row) > 10 else 1
        if end in (None, 0):
            continue  # still running or aborted: phase stats are incomplete
        filename = (row[6] or '').replace('\\', '/')
        text = f"{row[1] or ''} {filename} {row[2] or ''}".lower()
        suggested = filename.lower() in scenario_files or any(
            re.search(r'\b' + re.escape(sw) + r'\b', text) for sw in software if len(sw) > 2)
        runs.append({'run_id': row[0], 'name': row[1], 'uri': row[2], 'branch': row[3], 'created_at': row[4],
                     'filename': filename, 'machine': row[8] if len(row) > 8 else None, 'suggested': bool(suggested)})
    return {'api': local_api_url(), 'runs': runs}


def compare_with_local_run(name, machine_id, run_id, reference=None):
    """local run vs. Energy-ID category: matched phases/steps, scale factor, projected alternatives"""
    cfg = settings()
    build_category_bundle(name, machine_id)
    bundle_path, _ = category_paths(name, machine_id)
    # computed fresh every time (a few seconds; the run data itself is cached by gmt_bundle)
    out = ai_dir(cfg) / 'last_local_comparison.json'
    args = ['--api', local_api_url(), 'compare-local', run_id, '--category-bundle', str(bundle_path), '--out', str(out)]
    if reference:
        args += ['--reference', reference]
    # the public cache dir is passed by _gmt_bundle; gmt_bundle keeps other APIs in a sub-folder of it
    _gmt_bundle(args, timeout=300)
    result = json.loads(out.read_text(encoding='utf-8'))
    if not result.get('reference_software'):
        result['suggested_categories'] = suggest_categories(result.get('local_run') or {}, exclude=name)
    return result


# ---------------------------------------------------------------------------------------------------------
# local measurement of an Energy-ID scenario (button "Szenario lokal messen")
# ---------------------------------------------------------------------------------------------------------

def _repo_name(uri):
    return (uri or '').rstrip('/').rsplit('/', 1)[-1].removesuffix('.git')


def scenario_sources(uri, filename):
    """where the scenario can be run from: local copies next to the GMT folder (e.g. DBMS-bench-laptop with
    lower memory limits) that contain the file, configured folders (ai_optimizer.local_repos), then the original"""
    cfg = settings()
    name = _repo_name(uri).lower()
    rel = (filename or '').replace('\\', '/')
    folders = []
    configured = (cfg.get('local_repos') or {}).get(uri) or (cfg.get('local_repos') or {}).get(_repo_name(uri))
    for f in ([configured] if isinstance(configured, str) else (configured or [])):
        folders.append(Path(f))
    base = ROOT.parent
    try:
        for d in sorted(base.iterdir()):
            if d.is_dir() and d.name.lower().startswith(name) and d.resolve() != ROOT.resolve():
                folders.append(d)
    except OSError:
        pass
    # copies adapted to this machine first (e.g. DBMS-bench-laptop with lower memory limits)
    folders.sort(key=lambda d: 0 if any(w in d.name.lower() for w in ('laptop', 'local', 'windows')) else 1)
    out, seen = [], set()
    for d in folders:
        key = str(d.resolve()).lower()
        if key in seen or not (d / rel).is_file():
            continue
        seen.add(key)
        out.append({'kind': 'folder', 'label': f'lokale Kopie: {d}', 'path': str(d)})
    if uri and uri.startswith('http'):
        out.append({'kind': 'git', 'label': f'Original von {uri} (wird geklont)', 'path': uri})
    return out


def local_scenarios(name, machine_id=None):
    """the Energy-ID scenarios of a category that can be measured locally, with their sources"""
    bundle = build_category_bundle(name, machine_id)
    found = {}
    for t in bundle.get('tasks', []):
        for e in t['software']:
            if not e.get('uri') or not e.get('filename'):
                continue
            key = (e['software'], e['uri'], e['filename'])
            item = found.setdefault(key, {'software': e['software'], 'uri': e['uri'], 'filename': e['filename'],
                                          'tasks': [], 'runtime_s': None})
            base = t.get('base_task', t['task'])
            if base not in item['tasks']:
                item['tasks'].append(base)
            if t['phase'] == '[RUNTIME]' and t.get('lifecycle', 'task') == 'task':
                item['runtime_s'] = e.get('duration_s')
    items = sorted(found.values(), key=lambda x: (x['software'].lower(), x['filename']))
    for i, it in enumerate(items):
        it['id'] = i
        it['sources'] = scenario_sources(it['uri'], it['filename'])
    return {'category': bundle.get('category'), 'scenarios': items}


# ---------------------------------------------------------------------------------------------------------
# measurement settings for runs started from the page ("Messeinstellungen"): config.yml stays untouched,
# the changes go into a copy that is passed to runner.py with --config-override
# ---------------------------------------------------------------------------------------------------------

PROVIDER_NAME = re.compile(r'^[a-z][a-z0-9_]*_(component|system|machine|container|core|process)$')


def _platform():
    return 'windows' if os.name == 'nt' else ('macos' if sys.platform == 'darwin' else 'linux')


def _settings_path():
    return ai_dir(settings()) / 'run_settings.json'


def _commented_providers(section):
    """providers that are commented out in a platform block of config.yml (e.g. '#cpu_energy_rapl_scaphandre_component:')"""
    text = (ROOT / 'config.yml').read_text(encoding='utf-8')
    m = re.search(r'^    ' + re.escape(section) + r':\s*$(.*?)(?=^    [a-z]+:\s*$|^[a-z]+:|\Z)', text, re.S | re.M)
    out = {}
    if not m:
        return out
    lines = m.group(1).splitlines()
    for i, line in enumerate(lines):
        pm = re.match(r'^\s*#\s*([a-z][a-z0-9_]+):\s*$', line)
        if pm and PROVIDER_NAME.match(pm.group(1)):
            rate = None
            for nxt in lines[i + 1:i + 4]:
                rm = re.match(r'^\s*#\s*sampling_rate:\s*(\d+)', nxt)
                if rm:
                    rate = int(rm.group(1))
                    break
            out[pm.group(1)] = rate
    return out


def run_settings():
    import yaml  # pylint: disable=import-outside-toplevel
    cfg = yaml.safe_load((ROOT / 'config.yml').read_text(encoding='utf-8'))
    mp = cfg.get('measurement', {}).get('metric_providers', {}) or {}
    try:
        saved = json.loads(_settings_path().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        saved = {}
    providers = []
    for section in (_platform(), 'common'):
        active = mp.get(section) or {}
        for name, params in active.items():
            params = params or {}
            providers.append({'name': name, 'section': section, 'in_config': True, 'config_enabled': True,
                              'config_sampling_rate': params.get('sampling_rate'),
                              'other_params': sorted(k for k in params if k != 'sampling_rate')})
        for name, rate in _commented_providers(section).items():
            if name not in active:
                # commented providers of the platform block only need a sampling rate; the common ones
                # (electricitymaps, sdia, ...) need tokens or hardware data -> only in config.yml
                providers.append({'name': name, 'section': section, 'in_config': True, 'config_enabled': False,
                                  'config_sampling_rate': rate, 'other_params': [],
                                  'locked': section == 'common' or rate is None})
    for p in providers:
        s = saved.get(p['name']) or {}
        p['enabled'] = s.get('enabled', p['config_enabled'])
        p['sampling_rate'] = s.get('sampling_rate', p['config_sampling_rate'])
        p['changed'] = bool(s) and (p['enabled'] != p['config_enabled'] or p['sampling_rate'] != p['config_sampling_rate'])
    return {'platform': _platform(), 'providers': providers, 'custom': any(p['changed'] for p in providers),
            'note': 'Gilt nur für Runs, die von dieser Seite gestartet werden; config.yml bleibt unverändert.'}


def save_run_settings(changes):
    """changes: {provider: {enabled: bool, sampling_rate: int}}; only providers known from config.yml"""
    known = {p['name']: p for p in run_settings()['providers']}
    out = {}
    for name, val in (changes or {}).items():
        if name not in known or not isinstance(val, dict):
            raise ValueError(f'unknown provider {name}')
        enabled = bool(val.get('enabled'))
        rate = val.get('sampling_rate')
        if rate is not None:
            if not isinstance(rate, int) or not 10 <= rate <= 10000:
                raise ValueError(f'sampling_rate for {name} must be 10..10000 ms')
        p = known[name]
        if p.get('locked') and enabled:
            raise ValueError(f'{name} needs further parameters; enable it in config.yml')
        if enabled != p['config_enabled'] or rate != p['config_sampling_rate']:
            out[name] = {'enabled': enabled, 'sampling_rate': rate}
    path = _settings_path()
    if out:
        path.write_text(json.dumps(out, indent=1), encoding='utf-8')
    elif path.exists():
        path.write_text('{}', encoding='utf-8')
    return run_settings()


def build_config_override():
    """config.yml with the saved provider settings applied, or None if nothing differs"""
    st = run_settings()
    if not st['custom']:
        return None
    import yaml  # pylint: disable=import-outside-toplevel
    cfg = yaml.safe_load((ROOT / 'config.yml').read_text(encoding='utf-8'))
    mp = cfg.setdefault('measurement', {}).setdefault('metric_providers', {})
    for p in st['providers']:
        if not p['changed']:
            continue
        block = mp.get(p['section']) or {}
        if not p['enabled']:
            block.pop(p['name'], None)
        else:
            entry = dict(block.get(p['name']) or {})
            if p['sampling_rate'] is not None:
                entry['sampling_rate'] = p['sampling_rate']
            block[p['name']] = entry
        mp[p['section']] = block or None
    path = ai_dir(settings()) / 'config_localrun.yml'  # gitignored cache folder, never sent to the browser
    path.write_text(yaml.safe_dump(cfg, sort_keys=False, allow_unicode=True), encoding='utf-8')
    return path


class LocalRun:
    """one runner.py process at a time, started by the agent; output goes to a log file"""

    def __init__(self):
        self.proc = None
        self.info = {}
        self.log_path = None

    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def start(self, scenario, source, kind='scenario', job=None):
        if self.running():
            raise RuntimeError('a local run is already running')
        cfg = settings()
        filenames = scenario['filename'] if isinstance(scenario['filename'], list) else [scenario['filename']]
        if kind == 'new_software':
            run_name = f"Energy ID Neues Programm: {job['name']} vs. {job['reference']} ({time.strftime('%Y-%m-%d %H:%M')})"
        else:
            run_name = f"Energy ID Vergleich: {scenario['software']} {Path(filenames[0]).as_posix()} ({time.strftime('%Y-%m-%d %H:%M')})"
        self.log_path = ai_dir(cfg) / 'local_run.log'
        cmd = [sys.executable, str(ROOT / 'runner.py'), '--uri', source['path']]
        for f in filenames:
            cmd += ['--filename', f]
        cmd += ['--name', run_name, '--skip-optimizations']
        if source['kind'] == 'git' and scenario.get('branch'):
            cmd += ['--branch', scenario['branch']]
        override = build_config_override()
        if override:
            cmd += ['--config-override', str(override)]
        flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)  # Windows: lets us send Ctrl+Break to stop it
        if getattr(self, 'log_file', None):
            self.log_file.close()
        log_file = self.log_file = open(self.log_path, 'w', encoding='utf-8', errors='replace')  # pylint: disable=consider-using-with
        env = dict(os.environ, PYTHONUNBUFFERED='1')
        env.pop('GMT_AI_TRIGGER', None)
        self.proc = subprocess.Popen(cmd, cwd=ROOT, stdout=log_file, stderr=subprocess.STDOUT,  # pylint: disable=consider-using-with
                                     creationflags=flags, env=env)
        self.info = {'name': run_name, 'software': scenario['software'], 'filename': ', '.join(filenames),
                     'filenames': filenames, 'source': source['label'], 'started': time.time(), 'run_id': None,
                     'run_ids': {}, 'stopped': False, 'custom_settings': bool(override), 'kind': kind}
        log(f"local run started: {' '.join(cmd[1:])}")
        return self.status()

    def stop(self):
        if not self.running():
            return self.status()
        try:
            import signal  # pylint: disable=import-outside-toplevel
            if hasattr(signal, 'CTRL_BREAK_EVENT'):
                self.proc.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                self.proc.terminate()
            self.proc.wait(timeout=30)
        except Exception:  # pylint: disable=broad-except
            self.proc.kill()
        self.info['stopped'] = True
        return self.status()

    def _tail(self, n=14):
        try:
            lines = self.log_path.read_text(encoding='utf-8', errors='replace').splitlines()
        except (OSError, AttributeError):
            return []
        # drop ANSI colours and empty lines
        lines = [re.sub(r'\x1b\[[0-9;]*m', '', l).rstrip() for l in lines]
        return [l for l in lines if l.strip()][-n:]

    def status(self):
        if self.proc is None:
            return {'state': 'idle'}
        code = self.proc.poll()
        state = 'running' if code is None else ('stopped' if self.info.get('stopped') else ('finished' if code == 0 else 'failed'))
        if state == 'finished' and len(self.info.get('run_ids') or {}) < len(self.info.get('filenames') or [1]):
            try:
                r = requests.get(local_api_url() + '/v2/runs', params={'limit': 20, 'failed': 'false'}, timeout=15)
                for row in (r.json().get('data') or []) if r.status_code == 200 else []:
                    if row[1] == self.info['name']:
                        fname = (row[6] or '').replace('\\', '/')
                        self.info['run_ids'].setdefault(fname, row[0])
                        if not self.info.get('run_id'):
                            self.info['run_id'] = row[0]  # newest run with this name
            except Exception:  # pylint: disable=broad-except
                pass
        error = self._error() if state == 'failed' else None
        return {'state': state, 'exit_code': code, 'elapsed_s': round(time.time() - self.info.get('started', time.time())),
                'log_tail': self._tail(), 'error': error, **self.info}

    def _error(self):
        """the actual GMT error from the runner log (without the data frame dump behind it) and the failed run's link"""
        try:
            text = re.sub(r'\x1b\[[0-9;]*m', '', self.log_path.read_text(encoding='utf-8', errors='replace'))
        except (OSError, AttributeError):
            return None
        msg = None
        for line in text.splitlines():
            m = re.match(r'\s*(?:Final_exception \(\w+\)|\w*Error): (.+)', line)
            if m:
                msg = m.group(1)
        if msg:
            msg = re.split(r"',\s", msg)[0].replace("('", '').strip().rstrip("'")  # "('message', <DataFrame>)" -> message
        link = re.search(r'Run-ID Link: (\S+)', text)
        return {'message': msg[:400] if msg else None, 'link': link.group(1) if link else None}


LOCAL_RUN = LocalRun()


# ---------------------------------------------------------------------------------------------------------
# "Neues Programm testen" (pilot: Compression Tools). The scenario of the Energy-ID cluster runs (SEBOM
# compression/usage_scenario-<tool>.yml) is the template: same image, same corpus, same flow names; only the
# package and the two commands change. A reference tool from Energy ID is measured right before with the same
# template, so the new tool can be placed next to the cluster values. The output size is captured as custom
# metric output_bytes, so the compression ratio comes from the same run.
# ---------------------------------------------------------------------------------------------------------

COMPRESSION_TOOLS = {  # exactly as in green-coding-solutions/SEBOM compression/usage_scenario-<tool>.yml
    'zstd': ('zstd', 'zstd -c {in} > {out}', 'zstd -dc {in} > {out}', 'zst'),
    'lz4': ('lz4', 'lz4 -c {in} > {out}', 'lz4 -dc {in} > {out}', 'lz4'),
    'gzip': ('gzip', 'gzip -c {in} > {out}', 'gzip -dc {in} > {out}', 'gz'),
    'bzip2': ('bzip2', 'bzip2 -c {in} > {out}', 'bzip2 -dc {in} > {out}', 'bz2'),
    'xz': ('xz', 'xz -c {in} > {out}', 'xz -dc {in} > {out}', 'xz'),
    'lzip': ('lzip', 'lzip -c {in} > {out}', 'lzip -dc {in} > {out}', 'lz'),
    'brotli': ('brotli', 'brotli -c {in} > {out}', 'brotli -dc {in} > {out}', 'br'),
    'p7zip': ('p7zip', '7za a {out} {in}', '7za e {in} -o{outdir} -y', '7z'),
}
# ready-made entries for the form; every command pair was round-trip tested (compress, decompress, byte-identical)
# fields: name, Fedora package(s), compress, decompress, extension, reference from Energy ID (same file format or
# same tool), group ('new' = not in Energy ID, 'setting' = non-default setting of a tool in Energy ID), note
COMPRESSION_CATALOG = [
    ('pigz', 'pigz', 'pigz -c {in} > {out}', 'pigz -dc {in} > {out}', 'gz', 'gzip', 'new', 'gzip-kompatibel, nutzt alle Kerne'),
    ('pbzip2', 'pbzip2', 'pbzip2 -c {in} > {out}', 'pbzip2 -dc {in} > {out}', 'bz2', 'bzip2', 'new', 'bzip2-kompatibel, parallel'),
    ('lbzip2', 'lbzip2', 'lbzip2 -c {in} > {out}', 'lbzip2 -dc {in} > {out}', 'bz2', 'bzip2', 'new', 'bzip2-kompatibel, parallel'),
    ('plzip', 'plzip', 'plzip -c {in} > {out}', 'plzip -dc {in} > {out}', 'lz', 'lzip', 'new', 'lzip-kompatibel, parallel'),
    ('pixz', 'pixz', 'pixz -i {in} -o {out}', 'pixz -d -i {in} -o {out}', 'xz', 'xz', 'new', 'xz-kompatibel, parallel'),
    ('zopfli', 'zopfli gzip', 'zopfli -c {in} > {out}', 'gzip -dc {in} > {out}', 'gz', 'gzip', 'new',
     'sehr starke gzip-Kompression, sehr langsam (100 MB: mehrere Minuten); entpackt wird mit gzip'),
    ('lzop', 'lzop', 'lzop -c {in} > {out}', 'lzop -dc {in} > {out}', 'lzo', 'lz4', 'new', 'sehr schnell, schwache Kompression'),
    ('bzip3', 'bzip3', 'bzip3 -e -c {in} > {out}', 'bzip3 -d -c {in} > {out}', 'bz3', 'bzip2', 'new', 'Nachfolger von bzip2'),
    ('compress', 'ncompress', 'compress -c {in} > {out}', 'uncompress -c {in} > {out}', 'Z', 'gzip', 'new', 'klassisches Unix-LZW'),
    ('lrzip', 'lrzip', 'lrzip -q -o {out} {in}', 'lrzip -q -d -o {out} {in}', 'lrz', 'xz', 'new', 'für große Dateien mit Wiederholungen'),
    ('zstd -1', 'zstd', 'zstd -1 -c {in} > {out}', 'zstd -dc {in} > {out}', 'zst', 'zstd', 'setting', 'schnellste Stufe (Standard: 3)'),
    ('zstd -19', 'zstd', 'zstd -19 -c {in} > {out}', 'zstd -dc {in} > {out}', 'zst', 'zstd', 'setting', 'stärkste normale Stufe (Standard: 3)'),
    ('zstd -T0', 'zstd', 'zstd -T0 -c {in} > {out}', 'zstd -dc {in} > {out}', 'zst', 'zstd', 'setting', 'alle Kerne, Standardstufe'),
    ('gzip -1', 'gzip', 'gzip -1 -c {in} > {out}', 'gzip -dc {in} > {out}', 'gz', 'gzip', 'setting', 'schnellste Stufe (Standard: 6)'),
    ('gzip -9', 'gzip', 'gzip -9 -c {in} > {out}', 'gzip -dc {in} > {out}', 'gz', 'gzip', 'setting', 'stärkste Stufe (Standard: 6)'),
    ('xz -1', 'xz', 'xz -1 -c {in} > {out}', 'xz -dc {in} > {out}', 'xz', 'xz', 'setting', 'schnelle Stufe (Standard: 6)'),
    ('xz -T0', 'xz', 'xz -T0 -c {in} > {out}', 'xz -dc {in} > {out}', 'xz', 'xz', 'setting', 'alle Kerne, Standardstufe'),
    ('brotli -q 5', 'brotli', 'brotli -q 5 -c {in} > {out}', 'brotli -dc {in} > {out}', 'br', 'brotli', 'setting',
     'mittlere Stufe (Standard: 11 = Maximum)'),
    ('brotli -q 1', 'brotli', 'brotli -q 1 -c {in} > {out}', 'brotli -dc {in} > {out}', 'br', 'brotli', 'setting', 'schnelle Stufe (Standard: 11)'),
    ('bzip2 -1', 'bzip2', 'bzip2 -1 -c {in} > {out}', 'bzip2 -dc {in} > {out}', 'bz2', 'bzip2', 'setting', 'kleinste Blockgröße (Standard: 9)'),
    ('lz4 -9', 'lz4', 'lz4 -9 -c {in} > {out}', 'lz4 -dc {in} > {out}', 'lz4', 'lz4', 'setting', 'Hochkompressionsmodus (Standard: 1)'),
    ('lzip -0', 'lzip', 'lzip -0 -c {in} > {out}', 'lzip -dc {in} > {out}', 'lz', 'lzip', 'setting', 'schnellste Stufe (Standard: 6)'),
    ('p7zip -mx1', 'p7zip', '7za a -mx1 {out} {in}', '7za e {in} -o{outdir} -y', '7z', 'p7zip', 'setting', 'schnelle Stufe (Standard: 5)'),
]
COMPRESSION_SIZES = [('1 MB', '/tmp/enwik8_1mb', 1, 1048576), ('10 MB', '/tmp/enwik8_10mb', 10, 10485760),
                     ('100 MB', '/tmp/enwik8', 100, 100000000)]
SAFE_PACKAGES = re.compile(r'^[A-Za-z0-9._+-]+( [A-Za-z0-9._+-]+)*$')


def _is_compression(name):
    return 'compression' in (name or '').lower()


def compression_scenario(title, package, compress, decompress, ext):
    """usage_scenario dict following the SEBOM compression template"""
    def fill(tmpl, src, dst, outdir=''):
        return tmpl.replace('{in}', src).replace('{out}', dst).replace('{outdir}', outdir)
    flow = [{'name': 'Prepare', 'hidden': True, 'container': 'fedora', 'commands': [
        {'type': 'console', 'command': 'curl -sS -o /tmp/enwik8.gz http://download.green-coding.io:8080/enwik8.gz',
         'note': 'Download enwik8 standard 100MB text compression benchmark (36MB zip)'},
        {'type': 'console', 'command': 'gunzip /tmp/enwik8.gz', 'note': 'Extract to get 100MB Wikipedia XML text file'},
        {'type': 'console', 'command': 'dd if=/tmp/enwik8 bs=1048576 count=1 of=/tmp/enwik8_1mb', 'note': 'Create exact 1MB slice'},
        {'type': 'console', 'command': 'dd if=/tmp/enwik8 bs=1048576 count=10 of=/tmp/enwik8_10mb', 'note': 'Create exact 10MB slice'},
    ]}]
    for label, src, mb, _ in COMPRESSION_SIZES:
        out = f'{src}.{ext}'
        flow.append({'name': f'Compress {label}', 'container': 'fedora', 'commands': [
            {'type': 'console', 'command': fill(compress, src, out), 'shell': 'bash', 'note': f'Compress {label} with {title}'},
            {'type': 'console', 'command': f'echo "$(date +%s%N) compressed_mb={mb}"', 'shell': 'bash', 'note': 'SCI metric'},
            {'type': 'console', 'command': f'echo "$(date +%s%N) output_bytes=$(stat -c%s {out})"', 'shell': 'bash',
             'note': 'Size of the compressed file (compression ratio)'},
        ]})
    for label, src, mb, _ in COMPRESSION_SIZES:
        tag = src.rsplit('/', 1)[-1].replace('enwik8_', '') if src.endswith('mb') else '100mb'
        flow.append({'name': f'Uncompress {label}', 'container': 'fedora', 'commands': [
            {'type': 'console', 'command': fill(decompress, f'{src}.{ext}', f'{src}_decompressed', f'/tmp/decomp_{tag}/'),
             'shell': 'bash', 'note': f'Decompress {label} with {title}'},
            {'type': 'console', 'command': f'echo "$(date +%s%N) uncompressed_mb={mb}"', 'shell': 'bash', 'note': 'SCI metric'},
        ]})
    return {
        'name': f'Compression Benchmark - {title}',
        'author': 'GMT Energy ID Optimizer (template: green-coding-solutions/SEBOM compression)',
        'description': f'Energy cost of {title} compression and decompression on enwik8, same template as the Energy ID cluster runs',
        'custom_metrics': {'compressed_mb': {'unit': 'MB', 'sci': True}, 'uncompressed_mb': {'unit': 'MB', 'sci': True},
                           'output_bytes': {'unit': 'Bytes', 'sci': False}},
        'services': {'fedora': {'image': 'fedora:44', 'entrypoint': ['sleep', 'infinity'],
                                'setup-commands': [{'command': f'dnf install -y {package} curl'}]}},
        'flow': flow,
    }


def new_software_templates(name):
    if not _is_compression(name):
        return {'supported': False, 'reason': 'Bisher nur für Compression Tools (gleichförmige Szenarien).'}
    catalog = [{'name': n, 'package': p, 'compress': c, 'decompress': d, 'ext': e, 'reference': r, 'group': g, 'note': note}
               for n, p, c, d, e, r, g, note in COMPRESSION_CATALOG]
    return {'supported': True, 'references': sorted(COMPRESSION_TOOLS), 'catalog': catalog,
            'default_reference': 'zstd',
            'example': {'name': 'pigz', 'package': 'pigz', 'compress': 'pigz -c {in} > {out}',
                        'decompress': 'pigz -dc {in} > {out}', 'ext': 'gz'},
            'placeholders': {'{in}': 'Eingabedatei', '{out}': 'Ausgabedatei', '{outdir}': 'Ausgabeordner (für Tools wie 7za)'},
            'image': 'fedora:44', 'corpus': 'enwik8 (1 / 10 / 100 MB)'}


def _scenario_repo():
    """git repository in the cache folder for generated scenarios (runner.py needs a repository root)"""
    d = ai_dir(settings()) / 'new_software_scenarios'
    d.mkdir(parents=True, exist_ok=True)
    if not (d / '.git').exists():
        subprocess.run(['git', 'init', '-q'], cwd=d, check=True)
    return d


def prepare_new_software(name, form):
    """validates the form, writes reference + new scenario, commits them; returns the job"""
    if not _is_compression(name):
        raise ValueError('only Compression Tools are supported so far')
    title = str(form.get('name') or '').strip()
    package = str(form.get('package') or '').strip()
    compress = str(form.get('compress') or '').strip()
    decompress = str(form.get('decompress') or '').strip()
    ext = str(form.get('ext') or '').strip().lstrip('.')
    ref = str(form.get('reference') or 'zstd').strip()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9 ._+-]{0,40}', title):
        raise ValueError('Name: 1-40 Zeichen, Buchstaben/Ziffern/._+-')
    if title.lower() in COMPRESSION_TOOLS:
        raise ValueError(f'{title} ist schon in Energy ID gemessen')
    if not SAFE_PACKAGES.match(package) or len(package) > 120:
        raise ValueError('Paket: dnf-Paketnamen, durch Leerzeichen getrennt')
    for label, cmd in (('Komprimieren', compress), ('Entpacken', decompress)):
        if not cmd or len(cmd) > 300 or '\n' in cmd or '{in}' not in cmd:
            raise ValueError(f'Befehl {label}: eine Zeile mit {{in}}')
    if '{out}' not in compress:
        raise ValueError('Befehl Komprimieren braucht {out}')
    if not re.fullmatch(r'[A-Za-z0-9]{1,10}', ext):
        raise ValueError('Dateiendung: 1-10 Buchstaben/Ziffern')
    if ref not in COMPRESSION_TOOLS:
        raise ValueError('unbekanntes Referenz-Tool')
    import yaml  # pylint: disable=import-outside-toplevel
    repo = _scenario_repo()
    slug = _slug(title)
    files = {}
    rp, rc, rd, re_ = COMPRESSION_TOOLS[ref]
    files[ref] = f'usage_scenario-ref-{ref}.yml'
    files[title] = f'usage_scenario-new-{slug}.yml'
    (repo / files[ref]).write_text(yaml.safe_dump(compression_scenario(ref, rp, rc, rd, re_), sort_keys=False), encoding='utf-8')
    (repo / files[title]).write_text(yaml.safe_dump(compression_scenario(title, package, compress, decompress, ext), sort_keys=False),
                                     encoding='utf-8')
    git = ['git', '-c', 'user.name=GMT Energy ID Optimizer', '-c', 'user.email=optimizer@localhost']
    subprocess.run(git + ['add', '-A'], cwd=repo, check=True)
    subprocess.run(git + ['commit', '-q', '--allow-empty', '-m', f'scenarios for {title} vs. {ref}'], cwd=repo, check=True)
    job = {'category': name, 'name': title, 'package': package, 'compress': compress, 'decompress': decompress, 'ext': ext,
           'reference': ref, 'repo': str(repo), 'files': files, 'created': time.strftime('%Y-%m-%dT%H:%M:%S')}
    (ai_dir(settings()) / 'new_software_job.json').write_text(json.dumps(job, indent=1), encoding='utf-8')
    return job


def start_new_software(name, form):
    job = prepare_new_software(name, form)
    scenario = {'software': f"{job['name']} (Referenz {job['reference']})",
                'filename': [job['files'][job['reference']], job['files'][job['name']]]}
    source = {'kind': 'folder', 'path': job['repo'], 'label': 'generierte Szenarien (Vorlage SEBOM compression)'}
    return LOCAL_RUN.start(scenario, source, kind='new_software', job=job)


def _custom_per_phase(run_id, metric):
    r = requests.get(local_api_url() + f'/v1/phase_stats/single/{run_id}', timeout=30)
    data = (r.json().get('data') or {}).get('data') or {} if r.status_code == 200 else {}
    out = {}
    for phase, pobj in data.items():
        m = (pobj.get('data') or {}).get(metric) or {}
        total = 0
        for det in (m.get('data') or {}).values():
            v = next(iter((det.get('data') or {}).values()), None) or {}
            if v.get('mean') is not None:
                total += float(v['mean'])
        if total:
            out[phase] = total
    return out


def new_software_result(machine_id=13):
    """local reference vs. local new tool (same machine, same template) + placement next to the Energy-ID values"""
    cfg = settings()
    try:
        job = json.loads((ai_dir(cfg) / 'new_software_job.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'state': 'none'}
    ids = job.get('run_ids') or {}
    st = LOCAL_RUN.status()
    if st.get('kind') == 'new_software' and st.get('run_ids'):
        ids = {**ids, **st['run_ids']}
        job['run_ids'] = ids
        (ai_dir(cfg) / 'new_software_job.json').write_text(json.dumps(job, indent=1), encoding='utf-8')
    ref_file, new_file = job['files'][job['reference']], job['files'][job['name']]
    if ref_file not in ids or new_file not in ids:
        return {'state': 'pending', 'job': job}
    build_category_bundle(job['category'], machine_id)
    bundle_path, _ = category_paths(job['category'], machine_id)
    def compare(run_id):
        out = ai_dir(cfg) / f'new_software_cmp_{run_id[:8]}.json'
        _gmt_bundle(['--api', local_api_url(), 'compare-local', run_id, '--category-bundle', str(bundle_path),
                     '--reference', _eid_name(job['reference'], bundle_path), '--out', str(out)], timeout=300)
        return json.loads(out.read_text(encoding='utf-8'))
    ref_cmp, new_cmp = compare(ids[ref_file]), compare(ids[new_file])
    new_by_task = {t['task']: t for t in new_cmp['tasks'] if not t.get('indirect')}
    sizes = {'ref': _custom_per_phase(ids[ref_file], 'custom_output_bytes'),
             'new': _custom_per_phase(ids[new_file], 'custom_output_bytes')}
    original = {f'Compress {label}': orig for label, _, _, orig in COMPRESSION_SIZES}
    bundle = json.loads(bundle_path.read_text(encoding='utf-8'))
    eid_ratio = {(t['task'], e['software']): e.get('compression_ratio') for t in bundle['tasks'] for e in t['software']}
    tasks = []
    for rt in ref_cmp['tasks']:
        if rt.get('indirect') or rt['task'] not in new_by_task or not rt.get('energy_id_reference'):
            continue
        nt = new_by_task[rt['task']]
        k = rt['local']['energy_j'] / rt['energy_id_reference']['energy_j']
        equiv = nt['local']['energy_j'] / k if k else None
        alts = [{'software': a['software'], 'energy_j': a['energy_id_energy_j'], 'is_reference': a['is_reference'],
                 'compression_ratio': eid_ratio.get((rt['task'], a['software']))} for a in rt['alternatives']]
        ratio_new = ratio_ref = None
        if rt['task'] in original:
            if sizes['new'].get(rt['local_phase']):
                ratio_new = round(original[rt['task']] / sizes['new'][rt['local_phase']], 3)
            if sizes['ref'].get(rt['local_phase']):
                ratio_ref = round(original[rt['task']] / sizes['ref'][rt['local_phase']], 3)
        rank = 1 + sum(1 for a in alts if equiv is not None and a['energy_j'] < equiv)
        tasks.append({'task': rt['task'], 'lifecycle': rt.get('lifecycle'), 'local_ref_j': rt['local']['energy_j'],
                      'local_new_j': nt['local']['energy_j'], 'local_ref_s': rt['local']['duration_s'],
                      'local_new_s': nt['local']['duration_s'], 'eid_ref_j': rt['energy_id_reference']['energy_j'],
                      'scale_factor': round(k, 4), 'new_eid_equivalent_j': round(equiv, 2) if equiv else None,
                      'change_vs_reference_pct': round((nt['local']['energy_j'] / rt['local']['energy_j'] - 1) * 100, 1),
                      'rank_among_energy_id': rank, 'n_energy_id': len(alts),
                      'compression_ratio_new': ratio_new, 'compression_ratio_ref_local': ratio_ref, 'energy_id': alts})
    return {'state': 'done', 'job': job, 'reference': job['reference'], 'new': job['name'], 'tasks': tasks,
            'scale_factor_stats': ref_cmp.get('scale_factor_stats'), 'local_energy_scope': ref_cmp['local_run'].get('energy_scope'),
            'notes': ['Lokal gemessen: Referenz und neues Programm direkt nacheinander, gleiche Vorlage, gleiche Maschine. '
                      'change_vs_reference_pct ist daher ein direkter Vergleich ohne Hochrechnung.',
                      'new_eid_equivalent_j = lokale Energie des neuen Programms / Umrechnungsfaktor der Referenz: '
                      'grobe Einordnung neben die Energy-ID-Werte.']}


def _eid_name(tool, bundle_path):
    """Energy-ID spelling of a tool (e.g. 'ZStd' for zstd)"""
    names = {e['software'] for t in json.loads(bundle_path.read_text(encoding='utf-8'))['tasks'] for e in t['software']}
    return next((n for n in names if n.lower() == tool.lower()), tool)


ALIASES = {'pg': 'postgresql', 'postgres': 'postgresql', 'maria': 'mariadb', 'sqlserver': 'mssql',
           'oracle': 'oracle db', 'dragonfly': 'dragonflydb', '7z': 'p7zip', '7zip': 'p7zip', 'vscode': 'vs code'}


def suggest_categories(local_run, exclude=None):
    """categories whose software appears in the run name, scenario file or repo (e.g. brotli -> Compression Tools)"""
    text = ' '.join(str(local_run.get(k) or '') for k in ('name', 'filename', 'uri')).lower()
    words = {w for w in re.split(r'[^a-z0-9]+', text) if w}
    words |= {ALIASES[w] for w in list(words) if w in ALIASES}
    hits = []
    for c in list_categories().get('categories', []):
        if c['category'] == exclude:
            continue
        found = [sw for sw in c['software'] if sw.lower() in words or
                 (len(sw) > 3 and re.search(r'\b' + re.escape(sw.lower()) + r'\b', text))]
        if found:
            best = max(c['machines'], key=lambda m: m.get('n_software') or 0)
            hits.append({'category': c['category'], 'software': found, 'machine_id': best['machine_id'],
                         'n_software': c['n_software']})
    hits.sort(key=lambda h: (-len(h['software']), -h['n_software']))
    return hits[:3]


def cached_category_findings(name, machine_id=None):
    _, findings_path = category_paths(name, machine_id)
    if findings_path.exists():
        return json.loads(findings_path.read_text(encoding='utf-8'))
    return None


def _prompt(bundle, cfg, mode='run'):
    skill = (SKILL_DIR / 'SKILL.md').read_text(encoding='utf-8')
    lang = {'de': 'German', 'en': 'English'}.get(cfg['language'], cfg['language'])
    system = (
        'You are the GMT Energy Optimizer. Follow the skill below exactly. The bundle is already computed, '
        'do not ask for files or run scripts. Answer with ONLY the JSON array of Section 5.1 (no prose, no '
        f'markdown fences). Write "title", "description" and "verify" in {lang}. Every number you state must '
        'appear in the bundle.\n'
        + ('This is a CATEGORY bundle ("kind": "category"): follow Section 8 of the skill, recommend per use case, '
           'and add the fields "use_case" and "software" to every finding.\n' if mode == 'category' else '')
        + 
        'Additional rules for the GMT dashboard:\n'
        '- Put all measurement-quality warnings (swap, TTY, other containers, virtualisation, noise) into ONE '
        'finding with criticality "blue"; they describe the measurement, not the software.\n'
        '- Do not invent command-line flags, config keys or tool options; name only settings that exist in the '
        'software under test (e.g. PostgreSQL parameters) or that appear in the bundle.\n'
        '- Every finding (except the one measurement-quality finding) must name a concrete change: a parameter '
        'with a target value, a code or loading strategy, a different software or a different time/place. '
        '"Phase X uses most energy" is not a finding: use the phase share as the reason inside a concrete one.\n'
        '- At most 6 findings, sorted by expected impact; keep each description under 600 characters.\n\n' + skill)
    user = 'bundle.json:\n' + json.dumps(bundle, ensure_ascii=False, separators=(',', ':'))
    return system, user


def log(msg):
    print(f'[KI-Modul {time.strftime("%H:%M:%S")}] {msg}', flush=True)


def _ask_once(system, user, cfg, key):
    log(f"asking {cfg['provider']} / {cfg['model']}: about {(len(system) + len(user)) // 4 // 1000}k tokens in, "
        f"waiting for the answer (usually 30 s - 3 min) ...")
    t0 = time.time()
    if cfg['provider'] == 'anthropic':
        r = requests.post((cfg.get('base_url') or 'https://api.anthropic.com') + '/v1/messages', timeout=cfg['timeout_s'],
                          headers={'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'},
                          json={'model': cfg['model'], 'max_tokens': cfg['max_tokens'], 'system': system,
                                'messages': [{'role': 'user', 'content': user}]})
        if r.status_code >= 400:
            raise LLMError(r.status_code, f'Anthropic API answered {r.status_code}: {r.text[:500]}')
        data = r.json()
        text = ''.join(b.get('text') or '' for b in data.get('content') or [] if b.get('type') == 'text')
        usage = data.get('usage', {})
    elif cfg['provider'] == 'openai':
        base = (cfg.get('base_url') or 'https://api.openai.com/v1').rstrip('/')
        body = {'model': cfg['model'], 'max_tokens': cfg['max_tokens'], 'temperature': 0.2,
                'messages': [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}]}
        if cfg.get('reasoning_effort'):
            if 'openrouter.ai' in base:
                body['reasoning'] = {'effort': cfg['reasoning_effort']}  # OpenRouter's unified parameter
            else:
                body['reasoning_effort'] = cfg['reasoning_effort']
        r = requests.post(base + '/chat/completions', timeout=cfg['timeout_s'],
                          headers={'Authorization': f'Bearer {key}'} if key else {}, json=body)
        if r.status_code >= 400:
            raise LLMError(r.status_code, f'{base} answered {r.status_code}: {r.text[:500]}')
        data = r.json()
        choice = (data.get('choices') or [{}])[0]
        text = (choice.get('message') or {}).get('content') or ''  # thinking models may return null
        if not text.strip():
            log(f"empty answer from {data.get('model') or cfg['model']} (finish_reason {choice.get('finish_reason')})")
        usage = data.get('usage', {})
        finish = choice.get('finish_reason')
    else:
        raise ValueError(f"unknown ai_optimizer.provider {cfg['provider']}")
    if cfg['provider'] == 'anthropic':
        finish = data.get('stop_reason')
    # routers like openrouter/free report the model that actually answered
    return text, {'seconds': round(time.time() - t0, 1), 'usage': usage, 'model': data.get('model') or cfg['model'],
                  'finish_reason': finish}


class LLMError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


RETRY_STATUS = {429, 500, 502, 503, 504, 529}


def ask_llm(bundle, cfg, key, mode='run'):
    """asks the configured model; on overload retries with a pause, then tries the fallback models"""
    system, user = _prompt(bundle, cfg, mode)
    models = [cfg['model']] + [m for m in (cfg.get('fallback_models') or []) if m != cfg['model']]
    last = None
    for model in models:
        for attempt in range(int(cfg.get('retries', 3)) + 1):
            try:
                return _ask_once(system, user, {**cfg, 'model': model}, key)
            except LLMError as exc:
                last = exc
                if exc.status in (400, 404) and 'model' in str(exc).lower():
                    log(f'{model} is not available for this key, skipping it')
                    break  # unknown or retired model: no retry, next model
                if exc.status not in RETRY_STATUS:
                    raise
            except requests.exceptions.Timeout as exc:
                last = exc
            if attempt < int(cfg.get('retries', 3)):
                pause = (10, 30, 60, 60)[min(attempt, 3)]
                log(f'{model} is busy ({getattr(last, "status", "timeout")}), retrying in {pause} s ...')
                time.sleep(pause)
        log(f'{model} unavailable, trying the next model' if model != models[-1] else f'{model} unavailable')
    raise RuntimeError(f'no model answered: {last}')


class NoFindingsError(RuntimeError):
    pass


def _ask_until_parsed(bundle, cfg, key, mode, raw):
    """asks the LLM at most twice. Thinking models on free tiers often spend the whole token budget on
    reasoning and return nothing (finish_reason length); the second try then asks for low reasoning effort."""
    info = {}
    for attempt in (1, 2):
        text, info = ask_llm(bundle, cfg, key, mode=mode)
        raw.write_text(text or '', encoding='utf-8')  # for debugging a bad answer
        log(f"answer after {info['seconds']} s from {info['model']}, saved to {raw}")
        try:
            return parse_findings(text), info
        except ValueError as exc:
            cut_off = not (text or '').strip() and info.get('finish_reason') in ('length', 'max_tokens')
            if attempt == 2:
                break
            if cut_off and cfg['provider'] == 'openai':
                cfg = {**cfg, 'reasoning_effort': 'low'}
                log('the model used its whole token budget for thinking and wrote no answer; '
                    'attempt 2 of 2 with reasoning effort low ...')
            else:
                log(f'{exc}; attempt 2 of 2 ...')
    if not (text or '').strip() and info.get('finish_reason') in ('length', 'max_tokens'):
        raise NoFindingsError(
            f"{info.get('model')} hat zweimal nur nachgedacht und keine Antwort geschrieben (Token-Limit erreicht). "
            'Bitte erneut starten oder in config.yml unter ai_optimizer ein anderes Modell eintragen.')
    raise NoFindingsError(f"{info.get('model')} hat zweimal keine auswertbaren Empfehlungen geliefert "
                          f'(Rohantwort: {raw.name}). Bitte erneut starten oder ein anderes Modell eintragen.')


def parse_findings(text):
    """extracts the JSON array even if the model wrapped it in prose or fences; if the answer was cut off,
    keeps every complete finding object"""
    text = text or ''
    start = text.find('[')
    if start < 0:
        raise ValueError('LLM answer is empty or contains no JSON array')
    m = re.search(r'\[.*\]', text, re.S)
    if m:
        try:
            findings = json.loads(m.group(0))
            return [f for f in findings if isinstance(f, dict) and f.get('title')]
        except json.JSONDecodeError:
            pass
    # salvage: decode objects one by one until the cut
    dec, pos, out = json.JSONDecoder(), start + 1, []
    while True:
        nxt = text.find('{', pos)
        if nxt < 0:
            break
        try:
            obj, end = dec.raw_decode(text, nxt)
        except json.JSONDecodeError:
            break
        if isinstance(obj, dict) and obj.get('title'):
            out.append(obj)
        pos = end
    if not out:
        raise ValueError('LLM answer was cut off before the first complete finding')
    log(f'answer was cut off, kept {len(out)} complete findings')
    return out


def _fmt_saving(s):
    if not isinstance(s, dict) or s.get('basis') in (None, 'unknown'):
        return None
    v, lo, hi, unit = s.get('value'), s.get('min'), s.get('max'), s.get('unit') or '%'
    if lo is not None and hi is not None and lo != hi:
        txt = f'{lo} bis {hi} {unit}'
    elif v is not None:
        txt = f'{v} {unit}'
    elif hi is not None:
        txt = f'bis {hi} {unit}'
    else:
        return None
    target = {'energy': 'Energie', 'co2': 'CO2'}.get(s.get('target') or 'energy', s.get('target'))
    basis = {'measured': 'gemessen', 'energy_id': 'Energy-ID-Vergleich', 'projected': 'hochgerechnet',
             'upper_bound': 'Obergrenze', 'computed': 'berechnet', 'peer_comparison': 'Vergleich mit ähnlicher Software'}
    return f"{txt} {target} ({basis.get(s['basis'], s['basis'])})"


def to_optimization(f):
    """maps one finding (SKILL.md 5.1) to the columns of the GMT optimizations table"""
    parts = [str(f.get('description', '')).strip()]
    saving = _fmt_saving(f.get('estimated_saving'))
    meta = []
    if saving:
        meta.append(f'Einsparung: {saving}')
    if f.get('confidence'):
        meta.append(f"Konfidenz: {f['confidence']}")
    if f.get('effort'):
        meta.append(f"Aufwand: {f['effort']}")
    if f.get('lever'):
        meta.append(f"Hebel: {f['lever']}")
    if meta:
        parts.append(' | '.join(meta))
    ev = [e for e in (f.get('evidence') or []) if isinstance(e, dict)][:4]
    if ev:
        parts.append('Beleg: ' + '; '.join(
            f"{e.get('metric')}{' (' + str(e['phase']) + ')' if e.get('phase') else ''} = {e.get('value')} {e.get('unit') or ''}".strip()
            for e in ev))
    if f.get('verify') and f['verify'] != '-':
        parts.append(f"Prüfen: {f['verify']}")
    crit = f.get('criticality') if f.get('criticality') in CRITICALITY else 'blue'
    label = str(f.get('label') or 'llm_finding')[:64]
    link = f.get('link') if isinstance(f.get('link'), str) and f['link'].startswith('http') else None
    return {'title': str(f['title'])[:250], 'description': '  •  '.join(p for p in parts if p),
            'criticality': crit, 'label': label, 'link': link}


def analyze(run_id):
    """bundle -> LLM -> list of optimization dicts (+ info about the call)"""
    cfg = settings()
    key = api_key(cfg)
    if key is None and not (cfg['provider'] == 'openai' and cfg.get('base_url', '') and 'localhost' in cfg['base_url']):
        raise RuntimeError(f"no API key: set the environment variable {cfg['api_key_env']} for the process that runs "
                           'tools/ai_agent.py (the key is never stored by GMT)')
    log(f'building the bundle for run {run_id} from the GMT API ...')
    t0 = time.time()
    bundle = build_bundle(run_id, cfg)
    log(f'bundle ready after {time.time() - t0:.0f} s')
    raw = ai_dir(cfg) / f'answer_{run_id}.txt'
    findings, info = _ask_until_parsed(bundle, cfg, key, 'run', raw)
    log(f'{len(findings)} recommendations parsed')
    return [to_optimization(f) for f in findings], info
