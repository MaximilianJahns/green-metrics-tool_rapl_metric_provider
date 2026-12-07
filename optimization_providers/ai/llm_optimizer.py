"""
KI-Modul (HTW Berlin, CASO AP3): LLM-based energy optimizations as a GMT optimization reporter.

Runs only when started explicitly (tools/ai_agent.py sets GMT_AI_TRIGGER=1), never during a
normal measurement run, so no tokens are spent and no key is needed for regular use.
See lib/ai_optimizer.py and skills/gmt-energy-optimizer/GMT_INTEGRATION.md.
"""

import os

from optimization_providers.base import Criticality, register_reporter
from lib.db import DB

REPORTER_NAME = 'llm-optimizer'
REPORTER_ICON = 'magic'

LAST_INFO = {}  # filled for tools/ai_agent.py (count, model, seconds)


# pylint: disable=unused-argument
@register_reporter('ai_energy_optimizer', Criticality.INFO, REPORTER_NAME, REPORTER_ICON)
def ai_energy_optimizer(self, run, measurements, repo_path, network, notes, phases):
    if os.environ.get('GMT_AI_TRIGGER') != '1':
        return
    from lib import ai_optimizer  # pylint: disable=import-outside-toplevel

    LAST_INFO.clear()
    optimizations, info = ai_optimizer.analyze(self.run_id)

    # a re-analysis replaces the previous LLM findings of this run
    DB().query("DELETE FROM optimizations WHERE run_id = %s AND reporter = %s", params=(self.run_id, REPORTER_NAME))
    for o in optimizations:
        DB().query("""
            INSERT INTO optimizations (run_id, title, label, criticality, reporter, icon, description, link)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """, params=(self.run_id, o['title'], o['label'], o['criticality'], REPORTER_NAME, self.icon,
                         o['description'], o['link']))
    LAST_INFO.update(info, count=len(optimizations))
