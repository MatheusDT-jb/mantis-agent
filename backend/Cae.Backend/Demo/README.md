# Welcome tour demo run

Fixtures for the welcome tour (`POST /api/demo/run`, see `Endpoints/DemoEndpoints.cs`). The backend replays the
recorded run through the same code paths as a live run; no AI worker or Copilot call is made and the recorded model
usage is not counted in telemetry.

| File | What |
|---|---|
| `documents/*.pdf` | 3 fictional notices (Alfa Energia, Beta Siderurgia, Gama Varejo) |
| `golden_records.csv` | Demo golden records (added to the account's library without becoming the default for new runs; the account's *Welcome tour* run uses it) |
| `events.json` | Step / document / run events of the recorded run, in order |
| `records/*.json` | The 3 record JSONs (posted like the worker does; HUMAN_REVIEW creates a review task) |
| `outputs/*` | Exceptions report and run manifest |

Expected results (hybrid mode + Copilot double-check): demo_01 **AUTO_APPROVED**, demo_02 **APPROVED_WITH_NOTES**
(title "Dividendos", body JCP → Copilot confirms), demo_03 **HUMAN_REVIEW** (payment 21/08 before the ex-date 25/08,
fixed in the tour by correcting the payment date to 31/08/2026).

Regenerate (from `ai-worker/`):

```powershell
uv run --no-project --with reportlab python tests/demo/make_demo_documents.py   # documents + golden records
uv run python tests/demo/record_demo_run.py                                       # needs Ollama + Copilot
```

`record_demo_run.py` only writes the fixtures when the three outcomes match.
