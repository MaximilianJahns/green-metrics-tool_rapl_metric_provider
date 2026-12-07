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
}

CRITICALITY = {'red', 'orange', 'yellow', 'green', 'blue'}


def settings():
    cfg = dict(DEFAULTS)
    cfg.update((GlobalConfig().config.get('ai_optimizer') or {}))
    return cfg


def api_key(cfg):
    env = cfg.get('api_key_env') or ''
    key = os.environ.get(env, '').strip() if env else ''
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


def _prompt(bundle, cfg):
    skill = (SKILL_DIR / 'SKILL.md').read_text(encoding='utf-8')
    lang = {'de': 'German', 'en': 'English'}.get(cfg['language'], cfg['language'])
    system = (
        'You are the GMT Energy Optimizer. Follow the skill below exactly. The bundle is already computed, '
        'do not ask for files or run scripts. Answer with ONLY the JSON array of Section 5.1 (no prose, no '
        f'markdown fences). Write "title", "description" and "verify" in {lang}. Every number you state must '
        'appear in the bundle.\n'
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
    else:
        raise ValueError(f"unknown ai_optimizer.provider {cfg['provider']}")
    # routers like openrouter/free report the model that actually answered
    return text, {'seconds': round(time.time() - t0, 1), 'usage': usage, 'model': data.get('model') or cfg['model']}


class LLMError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


RETRY_STATUS = {429, 500, 502, 503, 504, 529}


def ask_llm(bundle, cfg, key):
    """asks the configured model; on overload retries with a pause, then tries the fallback models"""
    system, user = _prompt(bundle, cfg)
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
    for attempt in (1, 2, 3):
        text, info = ask_llm(bundle, cfg, key)
        raw.write_text(text or '', encoding='utf-8')  # for debugging a bad answer
        log(f"answer after {info['seconds']} s from {info['model']}, saved to {raw}")
        try:
            findings = parse_findings(text)
            break
        except ValueError as exc:
            if attempt == 3:
                raise
            log(f'{exc}; asking once more')
    log(f'{len(findings)} recommendations parsed')
    return [to_optimization(f) for f in findings], info
