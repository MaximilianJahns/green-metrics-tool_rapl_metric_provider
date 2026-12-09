#!/usr/bin/env python3
"""
KI-Modul (HTW Berlin, CASO AP3): local agent behind the "KI-Analyse starten" button in the GMT dashboard.

  set ANTHROPIC_API_KEY=...            (PowerShell: $env:ANTHROPIC_API_KEY = "...")
  python tools/ai_agent.py             # serves http://127.0.0.1:9143 for the dashboard button
  python tools/ai_agent.py --run <id>  # one analysis from the command line, no server

Endpoints (all but /status need the dashboard origin and the header X-GMT-AI: 1)
  GET  /status
  POST /analyze/<run uuid>                         LLM analysis of an own run (writes the optimizations table)
  GET  /categories                                 Energy-ID software categories (Energy Optimizer page)
  GET  /category?name=<category>&machine=<id>      computed category comparison (public Energy-ID data)
  GET  /category/findings?name=..&machine=..       last LLM analysis of that category, if any
  POST /category/analyze?name=..&machine=..        new LLM analysis of that category
  GET  /local-runs?name=..&machine=..              finished runs of the local GMT (suggested ones marked)
  GET  /category/compare?name=..&machine=..&run=<uuid>[&reference=<software>]
                                                   local run vs. category: phases, scale factor, projections
  GET  /local-scenarios?name=..&machine=..         Energy-ID scenarios of the category that can be run locally
  POST /local-run/start?name=..&machine=..&scenario=<id>&source=<index>
                                                   starts runner.py for that scenario (one at a time)
  GET  /local-run/status                           state, elapsed time, last log lines, run id when done
  POST /local-run/stop                             stops the local run
  GET  /new-software/templates?name=..              form defaults for "Neues Programm testen" (Compression Tools)
  POST /new-software/start?name=..&machine=..  body {name, package, compress, decompress, ext, reference}
  GET  /new-software/result?machine=..             reference vs. new tool, placed next to the Energy-ID values
  GET  /run-settings                               metric providers (config.yml + saved changes for page runs)
  POST /run-settings   body {provider: {enabled, sampling_rate}}   saves changes ({} = back to config.yml)

Security model
- The API key lives only in the environment of this process. GMT, config.yml and git never see it.
- The agent binds to 127.0.0.1 only, so it is not reachable from other machines.
- Browsers may only call it from the dashboard origin (cluster.metrics_url in config.yml): every POST
  needs the header X-GMT-AI, which forces a CORS preflight that is answered for that origin only.
  Other web pages open in the same browser therefore cannot trigger an analysis.
- One analysis at a time; only valid run UUIDs are accepted.
"""

import argparse
import json
import os
import re
import sys
import tempfile
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.chdir(ROOT)
os.environ['GMT_AI_TRIGGER'] = '1'  # enables the ai_energy_optimizer reporter in this process only

# pylint: disable=wrong-import-position
# pyarrow (via pandas) raises a handled access violation while loading on Windows; with faulthandler
# enabled that prints a scary but harmless traceback. Load it once quietly before GMT enables faulthandler.
import faulthandler
faulthandler.disable()
try:
    import pandas  # noqa: F401  pylint: disable=unused-import
except Exception:  # pylint: disable=broad-except
    pass

from lib.global_config import GlobalConfig
from lib import ai_optimizer
import optimization_providers.base as base

UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
TAG = 'ai_energy_optimizer'
LOCK = threading.Lock()        # one LLM analysis at a time
BUILD_LOCK = threading.Lock()  # one category bundle build at a time (public API calls)


def run_analysis(run_id, user_id):
    if not base.reporters:
        base.import_reporters()
    from optimization_providers.ai import llm_optimizer  # pylint: disable=import-outside-toplevel
    others = [r.tag for r in base.reporters if r.tag != TAG]
    base.run_reporters(user_id, run_id, tempfile.gettempdir(), optimizations_ignore=others)
    return dict(llm_optimizer.LAST_INFO)


def _category_args(query):
    """validates ?name=&machine= against the digest, so only known categories reach gmt_bundle.py"""
    q = parse_qs(query)
    name = (q.get('name') or [''])[0]
    machine = (q.get('machine') or [''])[0]
    known = {c['category']: c for c in ai_optimizer.list_categories()['categories']}
    if name not in known:
        raise ValueError('unknown category')
    if machine in ('', 'all'):
        machine_id = None
    elif machine.isdigit() and int(machine) in {m.get('machine_id') for m in known[name].get('machines', [])}:
        machine_id = int(machine)
    else:
        raise ValueError('unknown machine for this category')
    return name, machine_id


def make_handler(allowed_origins, user_id):
    class Handler(BaseHTTPRequestHandler):
        server_version = 'gmt-ai-agent'

        def log_message(self, fmt, *args):  # no request bodies or headers in the log
            sys.stderr.write('ai_agent: ' + (fmt % args) + '\n')

        def _origin_ok(self):
            return self.headers.get('Origin') in allowed_origins

        def _send(self, code, payload=None):
            body = json.dumps(payload or {}).encode()
            self.send_response(code)
            if self._origin_ok():
                self.send_header('Access-Control-Allow-Origin', self.headers['Origin'])
                self.send_header('Vary', 'Origin')
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
                self.send_header('Access-Control-Allow-Headers', 'X-GMT-AI, Content-Type')
                self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):  # pylint: disable=invalid-name
            self._send(204 if self._origin_ok() else 403)

        def _json_body(self):
            length = int(self.headers.get('Content-Length') or 0)
            if length > 100_000:
                raise ValueError('request too large')
            try:
                body = json.loads(self.rfile.read(length) or b'{}')
            except ValueError as exc:
                raise ValueError('invalid JSON') from exc
            if not isinstance(body, dict):
                raise ValueError('invalid JSON')
            return body

        def _allowed(self):
            return self._origin_ok() and self.headers.get('X-GMT-AI') == '1'

        def _guarded(self, func):
            try:
                return self._send(200, func())
            except ValueError as exc:
                return self._send(422, {'error': str(exc)[:300]})
            except Exception as exc:  # pylint: disable=broad-except
                traceback.print_exc()
                return self._send(500, {'error': str(exc)[:500]})

        def do_GET(self):  # pylint: disable=invalid-name
            url = urlsplit(self.path)
            path = url.path.rstrip('/')
            if path == '/status':
                cfg = ai_optimizer.settings()
                return self._send(200, {'ready': ai_optimizer.api_key(cfg) is not None or 'localhost' in str(cfg.get('base_url')),
                                        'provider': cfg['provider'], 'model': cfg['model'], 'busy': LOCK.locked(),
                                        'building': BUILD_LOCK.locked(), 'features': ['run', 'category', 'compare', 'local_run', 'run_settings', 'new_software']})
            if path not in ('/categories', '/category', '/category/findings', '/local-runs', '/category/compare',
                            '/local-scenarios', '/local-run/status', '/run-settings',
                            '/new-software/templates', '/new-software/result'):
                return self._send(404, {'error': 'not found'})
            if not self._allowed():
                return self._send(403, {'error': 'forbidden'})
            if path == '/categories':
                return self._guarded(ai_optimizer.list_categories)
            if path == '/local-scenarios':
                def scenarios():
                    name, machine_id = _category_args(url.query)
                    with BUILD_LOCK:
                        return ai_optimizer.local_scenarios(name, machine_id)
                return self._guarded(scenarios)
            if path == '/run-settings':
                return self._guarded(ai_optimizer.run_settings)
            if path == '/new-software/templates':
                return self._guarded(lambda: ai_optimizer.new_software_templates(_category_args(url.query)[0]))
            if path == '/new-software/result':
                def result():
                    m = (parse_qs(url.query).get('machine') or ['13'])[0]
                    if not m.isdigit():
                        raise ValueError('invalid machine')
                    with BUILD_LOCK:
                        return ai_optimizer.new_software_result(int(m))
                return self._guarded(result)
            if path == '/local-run/status':
                return self._guarded(ai_optimizer.LOCAL_RUN.status)
            if path == '/local-runs':
                def runs():
                    q = parse_qs(url.query)
                    if q.get('name'):
                        name, machine_id = _category_args(url.query)
                        with BUILD_LOCK:
                            return ai_optimizer.list_local_runs(name, machine_id)
                    return ai_optimizer.list_local_runs()
                return self._guarded(runs)
            if path == '/category/compare':
                def compare():
                    name, machine_id = _category_args(url.query)
                    q = parse_qs(url.query)
                    run_id = (q.get('run') or [''])[0]
                    if not UUID.match(run_id):
                        raise ValueError('invalid run id')
                    reference = (q.get('reference') or [''])[0] or None
                    with BUILD_LOCK:
                        if reference is not None:
                            known = {e['software'] for t in ai_optimizer.build_category_bundle(name, machine_id)['tasks']
                                     for e in t['software']}
                            if reference not in known:
                                raise ValueError('unknown reference software')
                        return ai_optimizer.compare_with_local_run(name, machine_id, run_id, reference)
                return self._guarded(compare)
            if path == '/category/findings':
                return self._guarded(lambda: ai_optimizer.cached_category_findings(*_category_args(url.query)) or {})

            def build():
                name, machine_id = _category_args(url.query)
                with BUILD_LOCK:
                    return ai_optimizer.build_category_bundle(name, machine_id)
            return self._guarded(build)

        def do_POST(self):  # pylint: disable=invalid-name
            if not self._allowed():
                return self._send(403, {'error': 'forbidden'})
            url = urlsplit(self.path)
            if url.path.rstrip('/') == '/new-software/start':
                def start_new():
                    name, _ = _category_args(url.query)
                    body = self._json_body()
                    with BUILD_LOCK:
                        return ai_optimizer.start_new_software(name, body)
                return self._guarded(start_new)
            if url.path.rstrip('/') == '/run-settings':
                def save():
                    body = self._json_body()
                    if ai_optimizer.LOCAL_RUN.running():
                        raise ValueError('a local run is running; change the settings afterwards')
                    return ai_optimizer.save_run_settings(body)
                return self._guarded(save)
            if url.path.rstrip('/') == '/local-run/stop':
                return self._guarded(ai_optimizer.LOCAL_RUN.stop)
            if url.path.rstrip('/') == '/local-run/start':
                def start():
                    # only scenarios of the category and sources the agent found itself, by index (no paths from the browser)
                    name, machine_id = _category_args(url.query)
                    q = parse_qs(url.query)
                    sid, src = (q.get('scenario') or [''])[0], (q.get('source') or [''])[0]
                    if not sid.isdigit() or not src.isdigit():
                        raise ValueError('invalid scenario or source')
                    with BUILD_LOCK:
                        items = ai_optimizer.local_scenarios(name, machine_id)['scenarios']
                    if int(sid) >= len(items) or int(src) >= len(items[int(sid)]['sources']):
                        raise ValueError('unknown scenario or source')
                    scenario = items[int(sid)]
                    return ai_optimizer.LOCAL_RUN.start(scenario, scenario['sources'][int(src)])
                return self._guarded(start)
            if url.path.rstrip('/') == '/category/analyze':
                try:
                    name, machine_id = _category_args(url.query)
                except ValueError as exc:
                    return self._send(422, {'error': str(exc)})
                if not LOCK.acquire(blocking=False):
                    return self._send(409, {'error': 'an analysis is already running'})
                try:
                    return self._guarded(lambda: ai_optimizer.analyze_category(name, machine_id))
                finally:
                    LOCK.release()
            m = re.fullmatch(r'/analyze/([0-9a-f-]{36})', self.path)
            if not m or not UUID.match(m.group(1)):
                return self._send(422, {'error': 'invalid run id'})
            if not LOCK.acquire(blocking=False):
                return self._send(409, {'error': 'an analysis is already running'})
            try:
                info = run_analysis(m.group(1), user_id)
                return self._send(200, {'success': True, **info})
            except Exception as exc:  # pylint: disable=broad-except
                traceback.print_exc()
                return self._send(500, {'error': str(exc)[:500]})
            finally:
                LOCK.release()
    return Handler


def main():
    cfg = ai_optimizer.settings()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--run', help='analyse one run and exit')
    p.add_argument('--port', type=int, default=int(cfg.get('agent_port', 9143)))
    p.add_argument('--user-id', type=int, default=int(cfg.get('user_id', 1)))
    args = p.parse_args()

    if ai_optimizer.api_key(cfg) is None:
        print(f"WARNING: environment variable {cfg['api_key_env']} is not set - analyses will fail until it is.")

    if args.run:
        print(json.dumps(run_analysis(args.run, args.user_id), indent=2))
        return

    metrics_url = GlobalConfig().config['cluster']['metrics_url'].rstrip('/')
    allowed = {metrics_url} | set(cfg.get('allowed_origins') or [])
    server = ThreadingHTTPServer(('127.0.0.1', args.port), make_handler(allowed, args.user_id))
    print(f"KI-Agent on http://127.0.0.1:{args.port}  (provider {cfg['provider']}, model {cfg['model']})")
    print(f"accepting the dashboard at {', '.join(sorted(allowed))}; Ctrl+C to stop")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
