#!/usr/bin/env python3
"""
KI-Modul (HTW Berlin, CASO AP3): local agent behind the "KI-Analyse starten" button in the GMT dashboard.

  set ANTHROPIC_API_KEY=...            (PowerShell: $env:ANTHROPIC_API_KEY = "...")
  python tools/ai_agent.py             # serves http://127.0.0.1:9143 for the dashboard button
  python tools/ai_agent.py --run <id>  # one analysis from the command line, no server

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
LOCK = threading.Lock()


def run_analysis(run_id, user_id):
    if not base.reporters:
        base.import_reporters()
    from optimization_providers.ai import llm_optimizer  # pylint: disable=import-outside-toplevel
    others = [r.tag for r in base.reporters if r.tag != TAG]
    base.run_reporters(user_id, run_id, tempfile.gettempdir(), optimizations_ignore=others)
    return dict(llm_optimizer.LAST_INFO)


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

        def do_GET(self):  # pylint: disable=invalid-name
            if self.path.rstrip('/') != '/status':
                return self._send(404, {'error': 'not found'})
            cfg = ai_optimizer.settings()
            return self._send(200, {'ready': ai_optimizer.api_key(cfg) is not None or 'localhost' in str(cfg.get('base_url')),
                                    'provider': cfg['provider'], 'model': cfg['model'], 'busy': LOCK.locked()})

        def do_POST(self):  # pylint: disable=invalid-name
            if not self._origin_ok() or self.headers.get('X-GMT-AI') != '1':
                return self._send(403, {'error': 'forbidden'})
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
