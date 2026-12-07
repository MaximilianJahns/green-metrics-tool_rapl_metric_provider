# KI-Modul in the GMT dashboard

The energy optimizer skill runs inside GMT: a button on the run page ("KI-Analyse starten", tab
*Optimizations*) builds the bundle for that run, lets an LLM apply `SKILL.md` and stores the
recommendations in the regular GMT `optimizations` table, where they appear as cards.

```
dashboard button --POST--> tools/ai_agent.py (127.0.0.1:9143, holds the key)
                              | gmt_bundle.py run <id>   (all numbers, from the GMT API)
                              | LLM + SKILL.md            (Claude or any OpenAI-compatible API)
                              v
                           optimizations table  --> Optimizations tab (reporter "llm-optimizer")
```

| File | Role |
|---|---|
| `lib/ai_optimizer.py` | bundle -> LLM -> findings -> optimization rows; provider-agnostic |
| `optimization_providers/ai/llm_optimizer.py` | GMT optimization reporter; inactive unless started by the agent |
| `tools/ai_agent.py` | local HTTP agent for the button, or `--run <id>` from the command line |
| `frontend/js/stats.js` | the button; only shown when the agent answers |

## Start (Windows PowerShell)

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."      # only in this window, never in a file
.\.venv\Scripts\python.exe tools\ai_agent.py
```
Then open a run in the dashboard, tab *Optimizations*, button *KI-Analyse starten* (about 1-2 minutes).
Without the dashboard: `.\.venv\Scripts\python.exe tools\ai_agent.py --run <run_id>`.

Other models: see the `ai_optimizer` block in `config.yml.example` (NVIDIA NIM, Ollama).

## Security

- The key exists only in the environment of the agent process; GMT, `config.yml` and git never see it.
- The agent listens on 127.0.0.1 only; other machines cannot reach it.
- A browser can call it only from the dashboard origin (`cluster.metrics_url`): each POST needs the
  header `X-GMT-AI`, which forces a CORS preflight that the agent answers for that origin only.
- Normal measurement runs never call the LLM (the reporter is active only inside the agent process).
- One analysis at a time; only valid run UUIDs are accepted.

Cost: one analysis sends about 15-20k tokens (SKILL.md + bundle) and receives 2-4k.
