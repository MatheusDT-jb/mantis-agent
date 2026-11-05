# Corporate Actions Agent — BTG Pactual AI Dev Case

A code-first agent that reads corporate-action notices (*avisos aos acionistas*), **classifies** the event, **extracts** the fields, **validates** them against `golden_records.csv` and coherence rules, assigns **per-field confidence** with full traceability, **routes uncertainty** to a human with a justification, and emits **one JSON per document + a short exceptions report**.

It runs three ways:

| Way | What you get | Command |
|---|---|---|
| **CLI** (case deliverable) | `output/*.json`, `exceptions_report.md/.csv`, `run_manifest.json` | `cd ai-worker && uv run cae run` |
| **Full stack — Development** | React UI + .NET API + Python worker via Aspire, SQLite, host Ollama. Start with **no data** or **initial data** | `.\scripts\start.ps1 -Mode Dev [-Data Clean\|Initial]` |
| **Full stack — Production-style** | Everything in Docker (WSL2): PostgreSQL, SeaweedFS (S3), Ollama container, nginx | `.\scripts\start.ps1 -Mode Prod` |

Architecture overview: [ARCHITECTURE.md](./ARCHITECTURE.md) · Planning pack (phases, domain spec, BPMN workflows, AWS design): [planning/](./planning/README.md)

---

## 1. Quick start

### Prerequisites

`scripts\start.ps1` (Windows) and `scripts/start.sh` (Linux / macOS / WSL) check all of these for the chosen mode and offer to install/start whatever is missing; Ollama and the model are only needed for Development with local models. You can also install them by hand:

| Tool | Install (Windows) |
|---|---|
| .NET 10 SDK | `winget install Microsoft.DotNet.SDK.10` |
| Aspire CLI (same version as `Aspire.AppHost.Sdk`; the AppHost runs DCP and the dashboard from it) | `dotnet tool install -g Aspire.Cli --version 13.6.4` |
| uv + Python 3.12 | `winget install astral-sh.uv` → `uv python install 3.12` |
| Node.js 22 (≥ 22.12) | `winget install OpenJS.NodeJS.LTS` |
| Visual C++ runtime (torch / onnxruntime) | `winget install Microsoft.VCRedist.2015+.x64` |
| Ollama + model | `winget install Ollama.Ollama` → `ollama pull llama3.1:8b` |
| Docker Desktop (WSL2) | only for Production-style mode |

### Run the agent on the provided batch (no UI)

```powershell
cd ai-worker
uv sync
uv run cae run                       # uses ../documents and "../golden_records/golden records.csv", writes ../output
uv run cae run --no-copilot          # skip the Copilot investigation (uncertain items go straight to human review)
uv run cae eval                      # compare ../output with the hand-labeled expected results
uv run pytest                        # unit tests (rules, normalizers)
```

Copilot investigation needs a GitHub token with Copilot access: set `COPILOT_GITHUB_TOKEN` to a **fine-grained PAT** (`github_pat_…`) with the **Copilot Requests** permission, or pass `--github-token`. Classic PATs (`ghp_…`) are rejected by the Copilot API. Without a token, the run still completes and investigations escalate to human review with reason `INVESTIGATION_UNAVAILABLE`.

### Run the full application

```powershell
.\scripts\start.ps1          # asks: [1] Development  [2] Production-style; for Development, then the AI models and the data
.\scripts\start.ps1 -Mode Dev -Data Clean -Models Local     # same, without prompts (scripts\start.cmd Dev Clean Local)
```

```bash
./scripts/start.sh                         # Linux / macOS / WSL: same prompts and checks
./scripts/start.sh Dev Initial Copilot --yes
```

| Development models | What you get |
|---|---|
| **Local models + Copilot** (`Local`) | Llama via Ollama extracts and Laya classifies on this machine; Copilot investigates uncertain items and powers the chat. Needs Ollama + the model |
| **Copilot only** (`Copilot`) | No local models: nothing to install, download or run locally (Ollama and the Laya download are skipped), for machines that cannot run them. Needs a Copilot sign-in and network access to the Copilot API. The AppHost starts the worker with `CAE_LOCAL_MODELS=0` / `CAE_LAYA=0` (no Ollama health check, Laya not loaded), the status bar shows *Copilot only*, Run settings lock the pipeline to **Copilot only**, and Hybrid runs are rejected by the backend and the worker |

| Development data | What you get |
|---|---|
| **No data** (`Clean`) | Empty environment: no documents, no golden records, no runs, no signed-in user. Upload everything yourself (golden-records CSV in the middle column, notices in the first). Created fresh under `data/clean/` at **every start**, so restarting resets it |
| **Initial data** (`Initial`) | Persistent `data/` folder. On an empty database it seeds the default `golden records.csv` and the 8 sample notices from `documents/` (once; documents you delete stay deleted). Your previous work is kept |

If PowerShell says *"running scripts is disabled on this system"*, use `scripts\start.cmd` (works under any execution policy), run `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1`, or allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

The script checks prerequisites (offering to install or start what is missing), checks the toolchain for updates (.NET SDK, Aspire CLI, uv, Python, Node.js, Ollama + model, Docker Desktop) and offers to apply them, **stops any environment of this repo that is already running** (Development processes and Production-style containers; data and Docker volumes are kept), sets up the project in Development (dotnet local tools, `uv sync`, `npm install`, and a one-time download of the RapidOCR models, the Laya model and the Copilot runtime), and starts the Aspire AppHost. Open the **Aspire dashboard** link printed in the console; from there open the **frontend** URL (Production-style: http://localhost:8088).

| Switch (`start.ps1` / `start.sh`) | Effect |
|---|---|
| `-Yes` / `--yes` | Answer yes to every install/start/update prompt (unattended setup) |
| `-SkipUpdates` / `--skip-updates` | Skip the toolchain update check (offline or faster start) |
| `-CheckUpdates` / `--check-updates` | Also report outdated project packages (Aspire, NuGet, dotnet-ef, Python, npm); report only, nothing is changed |
| `-SetupOnly` / `--setup-only` | Check and set up the environment, then exit without stopping or starting anything |

On Linux/macOS `start.sh` installs per user where possible (.NET via `dotnet-install.sh` into `~/.dotnet`, uv, and the official Node.js 22 build into `~/.local`) and uses the package manager with `sudo` for system pieces (ICU and the OCR libraries libGL/GLib, Ollama, Docker Engine). On WSL it ignores the Windows programs on PATH and refuses to set up a checkout shared with Windows (e.g. `/mnt/c/...`), because that would replace the Windows `.venv`/`node_modules`: clone the repo into the Linux filesystem instead.

#### Tear everything down

```powershell
.\scripts\destroy.ps1 -DryRun     # show what would be destroyed (Linux/macOS: ./scripts/destroy.sh --dry-run)
.\scripts\destroy.ps1             # show the plan, then type "destroy" to confirm (scripts\destroy.cmd works under any execution policy)
```

Removes this checkout's environment: stops its processes (AppHost, DCP, dashboard, backend, worker, frontend, anything running from the repo) and the host Ollama; removes the Production-style containers, the Docker volumes declared in the AppHost (PostgreSQL, S3 store, Ollama models, backend data, Copilot home) and the images built from the repo's Dockerfiles; deletes `data/`, `ai-worker/.venv`, `frontend/node_modules`, `frontend/dist`, `bin`/`obj` and Python caches. Keep any part with `-KeepVolumes`, `-KeepImages`, `-KeepData`, `-KeepDeps`, `-KeepOllama` (`--keep-volumes`, ... in `destroy.sh`); `-Yes`/`--yes` skips the confirmation. Only processes of this checkout are matched, so other clones keep running. Machine-wide caches (NuGet, uv, Hugging Face, Copilot runtime, Ollama models), pulled images and installed tools are not touched; `start` reinstalls and recreates everything.

- **Sign in to Copilot** (third column): GitHub **Device Flow** (uses the project's GitHub OAuth App, client id `Ov23lisPW9jhekZcKOs9` in `aspire/AppHost/appsettings.json`; to use your own app, register one with *Device Flow* enabled and override `GitHub:ClientId` or the Aspire parameter `github-client-id`) or a **fine-grained PAT** (`github_pat_…`, permission *Copilot Requests*).
- **Upload documents** (first column, any supported format) and optionally your own **golden records CSV** (second column).
- **Run agent** → watch the GitHub-Actions-style dashboard (click a job's stage for a plain-language summary of that step, or anywhere else on the row for the final decision; every step panel has an *Open result* button for the full record) → completion pop-up with downloads → chat about the results, and resolve the **human review queue**: read the problems in plain language and type the fix (e.g. "the correct payment date is 17/07/2026"); Copilot prepares the change and you apply it with one click. The *Details* tab keeps the field-by-field view (approve / correct / reject; corrections are revalidated). Resolved documents show *Human review · approved / rejected*.
- **Welcome tour** (offered on the first visit, replay with **?** in the header): creates a demo run of 3 fictional notices (`backend/Cae.Backend/Demo/`, a recorded run replayed by `POST /api/demo/run`, no AI calls) showing the three results — auto-approved, approved with notes, human review — and walks you through resolving the human review.
- **Language**: English or Portuguese (globe button in the header; defaults to the browser language). Data produced by the agent (rule details, justifications, Copilot answers) is shown as produced.

---

## 2. How it works

```
document ─► parse/OCR ─► classify (Laya decision model + keyword rules) ─► extract (Llama, verbatim values + logprobs)
         ─► ground every value in the source ─► validate (golden records + coherence rules)
         ─► confidence fusion ─► [Copilot investigation with tools] ─► routing ─► JSON + exceptions report
```

Two **pipeline modes**, chosen per run in *Run settings* (gear next to *Run agent*), each LLM step with its own model picker: **Hybrid** (default, above: Laya + Ollama locally, Copilot only for uncertain documents) and **Copilot only** (Copilot classifies, extracts and investigates; no Laya/Ollama, RapidOCR still reads scans; extraction confidence is Copilot's self-reported value capped at 0.90). Both score 100% / 8/8 / 8/8 on the sample batch. See [planning/08](./planning/08-pipeline-modes.md).

| Step | Implementation |
|---|---|
| Parse | Format registry with magic-byte sniffing: pypdfium2 (text + per-character boxes), **RapidOCR** for scans (with targeted re-OCR of weak lines), python-docx, openpyxl, e-mail (.eml/.msg + attachments), HTML, XML, JSON, CSV, Markdown, ZIP |
| Classify | **[Laya](https://huggingface.co/convaiinnovations/laya)** (open-source decision model, multilingual checkpoint, ~1 s/doc on CPU) picks the event type; its temperature-calibrated probability is the confidence. A deterministic keyword classifier cross-checks it: any disagreement lowers the confidence (→ Copilot investigation), and when Laya is unsure, strong JCP legal/tax markers set the label (they beat a "Dividendos" title). Refit the calibration with `uv run python tests/eval/calibrate_laya.py` |
| Extract | Llama returns values **verbatim** (JSON schema); deterministic pt-BR normalizers produce typed values (dates, `Decimal`, rates, ratios). A focused second pass re-asks fields whose `null` was uncertain or whose value was unparseable |
| Ground | Every value must be found in the source (exact → normalized → type-aware → fuzzy) with page, quote, char span, bbox and OCR confidence. **No evidence ⇒ not EXTRACTED** |
| Validate | 30 deterministic rules (`GR-*` golden records, `ID-*` identifiers, `DT-*` dates on the B3 calendar, `AM-*` amounts, `RT-*` ratios, `CL-*` classification). Same functions are exposed as agent tools |
| Confidence | `c = min(cap_rules, c_llm × c_evidence × c_ocr) + c_cross`, every component stored in the JSON |
| Investigate | **GitHub Copilot SDK** session restricted to our custom tools (search document, page text, golden lookup, date/amount checks, B3 calendar, identifier validation); scanned pages attached as images. Cited evidence is **re-verified by code** before any confidence change; a failed blocking rule can never be overridden |
| Route | `AUTO_APPROVED` · `APPROVED_WITH_NOTES` · `HUMAN_REVIEW` (priority + machine reasons + justification) · `REJECTED` (policy in `ai-worker/config/policy.yaml`) |

### Output (one JSON per document)

Schema: [`ai-worker/schemas/corporate_action_record.schema.json`](./ai-worker/schemas/corporate_action_record.schema.json). Each record contains: document metadata (hash, parser, OCR quality) · classification (type, subtype, title-vs-body conflict, alternatives, justification, tax note) · **every field** with value, raw text, status (`EXTRACTED | INFERRED | DECLARED_PENDING | MISSING | NOT_APPLICABLE | ILLEGIBLE`), confidence breakdown, evidence (page/quote/bbox), rules applied, annotations · golden-record validation · all rule results with numbers · investigation trace (tool calls, verdicts) · routing decision with reasons · audit (prompt versions, timings).

---

## 3. Results on the provided batch

`uv run cae eval` against the hand-labeled set (`ai-worker/tests/eval/expected/expected.json`): **field accuracy 100%, classification 8/8, routing 8/8, 0 values without evidence**. The committed [`output/`](./output) was generated **with the Copilot investigation enabled**; without Copilot (`--no-copilot`) the same accuracy holds and docs 03/07 go to human review instead.

| # | Document | Type | Decision | Why |
|---|---|---|---|---|
| 01 | Energética Vale do Tietê | DIVIDENDO | AUTO_APPROVED | Clean; no per-share net invented (2026 IRRF rule is holder-dependent) |
| 02 | Banco Meridional | JCP | APPROVED_WITH_NOTES | net = gross × (1 − 17.5%) verified exactly; Laya's calibrated p(JCP) was only 0.47 → classification 0.47 → Copilot confirmed JCP |
| 03 | Siderúrgica Paranaense | **JCP** (title says *Dividendos*) | APPROVED_WITH_NOTES | Laya fell for the title (DIVIDENDO, p = 0.48); strong JCP body markers set the label at low confidence (0.36) + title/body conflict → Copilot confirmed JCP with verified quotes (remuneração do capital próprio, TJLP, 17.5%) |
| 04 | Rede Varejo | JCP | HUMAN_REVIEW (MEDIUM) | Payment date explicitly "A definir" → `DECLARED_PENDING`; Copilot does not guess dates |
| 05 | Aurora Saneamento | DIVIDENDO (intercalar) | HUMAN_REVIEW (HIGH) | `DT-004`: payment 10/07 before ex-date 16/07 — a blocking rule the investigator cannot override |
| 06 | Petroquímica Litoral | GRUPAMENTO 10:1 | APPROVED_WITH_NOTES | Ratio direction, record → first grouped day verified; Laya p ≈ 0.51 → Copilot confirmed GRUPAMENTO; AGE on a Saturday noted (minor) |
| 07 | Telecom Norte (scan) | JCP | APPROVED_WITH_NOTES | OCR (weak line re-OCR'd); Laya was unsure on the OCR text (RENDIMENTO, p = 0.19), JCP body markers set the label → Copilot read the attached page image and confirmed JCP and the OCR-derived values; `AM-001` corroborates the amounts |
| 08 | Construtora Horizonte | BONIFICAÇÃO 1:20 | HUMAN_REVIEW (HIGH) | Issuer not in golden records (`GR-001`); AGE on Corpus Christi noted |

---

## 4. Decisions, trade-offs and what I decided **not** to do

**Decisions**
- **Local open-source model for extraction (Llama via Ollama)** — documents never leave the machine for the bulk work, it is cheap and fast, and **token logprobs** give a measurable per-field confidence instead of an LLM's self-assessment.
- **LLM copies, code normalizes.** The model returns verbatim strings; parsing dates/decimals/ratios is deterministic (`Decimal`, never `float`). This keeps logprobs meaningful and makes every value traceable to a source span.
- **Rules are code, not prompts.** Coherence checks are pure, unit-tested functions; the LLMs can call them but cannot override them.
- **Copilot only where it adds value**: investigation of uncertain items and chat. It runs in an allow-listed session (only our tools; built-in shell/file tools unavailable) to neutralize prompt injection from documents.
- **Ports & adapters** so the same pipeline runs on AWS with Bedrock (see `planning/05-aws-architecture.md`).
- **Two EF Core migration sets** (SQLite for Dev, PostgreSQL for Production-style) from one DbContext, generated together by `scripts/add-migration.ps1`.

**Not done (and why)**
- **No fine-tuning / no vector database** — 8 short notices; retrieval and training add cost and risk without accuracy gains here.
- **No automatic splitting of multi-event notices** — they are detected and routed to a human (`MULTI_EVENT_SUSPECTED`); safer than guessing the split.
- **No auto-application of corrections** proposed by the chat — they are pending until a human confirms.
- **ISIN/CNPJ check digits are warnings in the `case` profile** — every synthetic identifier (including the golden records) fails them; the `production` profile makes them blocking.
- **No Docling in the default install** (optional extra `heavy`) — it pulls PyTorch; pypdfium2 + RapidOCR cover the batch and stay lightweight.
- **Legacy `.doc/.xls/.rtf` need LibreOffice** at runtime; without it they are rejected with a clear reason.
- **Single-tenant workspace** — documents and runs are shared; identity is recorded for audit. Multi-tenancy is a later concern.
- **No Bedrock adapters implemented yet** — designed, not coded (AWS is a target architecture for this case).

## 5. Assumptions

- Confidence threshold **0.90** for required fields and classification (policy file); MINOR rule warnings don't trigger investigation.
- B3 ex-date = next trading day after the record date (B3 holiday calendar from `holidays`, `BVMF`).
- JCP IRRF = 17.5% (2026+); dividends since 2026 have 10% IRRF only above R$ 50k/month per beneficiary, so no per-share net is expected.
- A value explicitly stated as pending ("A definir") is `DECLARED_PENDING`, never guessed.
- Document filenames are **not** evidence.

## 6. Repository layout

```
ai-worker/   Python 3.12 · FastAPI · LangGraph · Ollama client · Copilot SDK agents · rules · CLI (cae)
backend/     .NET 10 API (Minimal APIs, SignalR, EF Core) + migrations (SQLite, PostgreSQL)
frontend/    React + TypeScript (Vite) — 3-column VS Code-like workspace
aspire/      Aspire AppHost (Dev / Production-style) + ServiceDefaults
scripts/     start.ps1 / start.sh / start.cmd (mode + models + data prompts, prerequisite checks with install/setup, update checks), destroy.ps1 / destroy.sh / destroy.cmd (tear everything down), add-migration.ps1
output/      Case deliverable: record JSONs, exceptions report, run manifest
planning/    Plan, domain spec, local + AWS architecture, BPMN diagrams
documents/ golden_records/ enunciado/   Inputs provided by the case
```

## 7. Tests

- `ai-worker`: `uv run pytest` (rules, normalizers, Laya calibration maths, telemetry usage capture) and `uv run cae eval` (8-document labeled set).
- Backend: `dotnet test backend/Cae.Backend.Tests` (telemetry: field-quality buckets, cost/timing maths, worker `usage` events → `AiUsages` rows → summary, on in-memory SQLite).
- Backend/frontend: `dotnet build`, `npm run build` (type-check); end-to-end verified through the UI (upload → run → dashboard → review correction → revalidation → regenerated artifacts).
- End-to-end (Playwright, Edge): [`e2e/`](./e2e/README.md) drives the whole app — application, environment switches and the new features (welcome tour with the demo run, English/Portuguese, resolved-review status, clickable job rows) — into one HTML report with a screenshot per step: [e2e/report/e2e-report.html](./e2e/report/e2e-report.html).
