# 04 — Workflow (BPMN) & Case Scenarios

BPMN-style diagrams (draw.io, BPMN 2.0 shapes):

| Diagram | Scope |
|---|---|
| [diagrams/workflow-environment-bpmn.drawio](../docs/diagrams/workflow-environment-bpmn.drawio) | **Environment.** Page 1: start script with every option (environment Development \| Production-style, models Local + Copilot \| Copilot only, data No data \| Initial data, switches) → AppHost resource graph. Page 2: tear down (`destroy`, `-DryRun`, `-Keep*`) |
| [diagrams/workflow-run-bpmn.drawio](../docs/diagrams/workflow-run-bpmn.drawio) | **Run level.** Lanes: Operator · Frontend · Backend · AI Worker · Human reviewer. Upload + preview, golden records, optional Copilot sign-in, Run settings, the *run allowed?* gate, live dashboard, cancel, completion, human review with the review assistant, chat, telemetry |
| [diagrams/workflow-document-bpmn.drawio](../docs/diagrams/workflow-document-bpmn.drawio) | **Per-document subprocess** (one instance per document). Lanes: Parsing & OCR · Classification · Extraction & grounding · Validation · Copilot double-check · Routing & output. Gateways on the pipeline mode (**Hybrid** vs **Copilot only**) and on the Copilot double-check; cancel event subprocess |
| [diagrams/document-journey.drawio](../docs/diagrams/document-journey.drawio) | **Document journey** (overview). One notice from upload to decision with the technology at each step: format detection (filetype), text/OCR (pypdfium2, RapidOCR), type decision (Laya or Copilot + keyword guard), extraction (Llama via Ollama or Copilot), grounding (rapidfuzz), validation (golden records + rules), confidence, Copilot double-check, routing, outputs |

Notation: rounded rectangles = tasks (👤 user task, ⚙ service task), diamonds = exclusive gateways, thin circle = start, thick circle = end, circle on a task border = boundary event, dashed rounded box = event subprocess, dashed arrow = message flow. Green labels are *yes/success* branches, red labels are *no/failure*, purple italic labels depend on the pipeline mode.

---

## 1. Run-level process (summary)

```mermaid
flowchart LR
  s((Start)) --> account[Sign in to Mantis<br/>own account] --> upload[Upload notices<br/>any format · preview] --> gold[Golden records<br/>default or own CSV]
  gold --> signin["Link GitHub for Copilot<br/>(optional for Hybrid)"] --> settings[Run settings<br/>pipeline · models · double-check · rules]
  settings --> start[Run agent] --> ok{Run allowed?}
  ok -- "no: Copilot only without a linked GitHub /<br/>Hybrid in a Copilot-only environment" --> rej((400))
  ok -- yes --> dispatch[Backend: create run,<br/>dispatch job]
  dispatch --> perdoc[[Per-document subprocess ×N]]
  perdoc -. cancel requested .-> cancelled((Run cancelled))
  perdoc --> emit[Write JSONs +<br/>exceptions report + manifest]
  emit --> persist[Persist results · SignalR ·<br/>AI usage → telemetry]
  persist --> popup[Completion pop-up]
  popup --> g{Anything for<br/>human review?}
  g -- no --> done[👤 Download · chat · telemetry]
  g -- yes --> review[👤 Review: Resolve with the assistant<br/>or Details field by field]
  review --> d{Action}
  d -- approve / reject --> apply[Apply + audit +<br/>new artifact version]
  d -- correct --> reval[Revalidate] --> pass{Rules pass?}
  pass -- yes --> apply
  pass -- no --> review
  apply --> done --> e((End))
```

## 2. Per-document subprocess (summary)

```mermaid
flowchart LR
  s((Document<br/>received)) --> r{Supported &<br/>readable?}
  r -- no --> rej[REJECTED:<br/>exception entry]
  r -- yes --> t{Text layer?}
  t -- no --> ocr[RapidOCR<br/>page images kept]
  t -- yes --> lay[Build document:<br/>lines, boxes, OCR confidence]
  ocr --> lay
  lay --> m1{Pipeline mode?}
  m1 -- Hybrid --> laya[Laya: calibrated p]
  m1 -- Copilot only --> ccls[Copilot: label +<br/>p capped at 0.90]
  laya & ccls --> guard[Keyword guard:<br/>legal/tax markers, title vs body]
  guard --> ca{Corporate-action<br/>notice?}
  ca -- no --> nca[HUMAN_REVIEW:<br/>NOT_A_CORPORATE_ACTION]
  ca -- yes --> m2{Pipeline mode?}
  m2 -- Hybrid --> llama[Llama via Ollama:<br/>JSON + logprobs]
  m2 -- Copilot only --> cext[Copilot: values,<br/>confidence ≤ 0.90]
  llama & cext --> grd[Normalize + ground<br/>to source spans]
  grd --> rules[Golden records +<br/>coherence rules]
  rules --> conf[Confidence fusion<br/>rules profile]
  conf --> ok{All ≥ 0.90 and<br/>no rule issue?}
  ok -- yes --> auto[AUTO_APPROVED]
  ok -- no --> on{Double-check on<br/>and signed in?}
  on -- no --> hu[HUMAN_REVIEW:<br/>INVESTIGATION_UNAVAILABLE]
  on -- yes --> inv[Copilot investigator<br/>with our tools]
  inv -. error / timeout .-> hu
  inv --> ann[Re-verify quotes;<br/>apply verdicts]
  ann --> ok2{≥ 0.90 and no<br/>BLOCKING fail?}
  ok2 -- yes --> notes[APPROVED_WITH_NOTES]
  ok2 -- no --> hr[HUMAN_REVIEW<br/>+ justification]
  rej & nca & auto & hu & notes & hr --> out[Emit record JSON +<br/>exceptions entry + usage] --> e((End))
```

Cancel is an event subprocess: the worker checks it before every stage and stops with `RunCancelled`.

---

## 3. Case scenarios

Each scenario lists its trigger, the path through the diagrams, and the observable outcome (record + UI). **S1–S8 are exercised by the provided batch** (sample number in brackets). The rest are covered by synthetic tests.

### Happy paths

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S1 | Clean cash dividend [01] | readable → text layer → classify `DIVIDENDO` (p ≥ 0.9) → extract → all rules PASS → all fields ≥ 0.90 | `AUTO_APPROVED`. Per-share net stays `NOT_APPLICABLE` (holder-dependent IRRF since 2026). No Copilot call |
| S2 | Clean JCP [02] | … `JCP` → `AM-001` net = gross × 0.825 PASS (adds `c_cross`) | `AUTO_APPROVED` |
| S3 | Clean stock event (grupamento) [06] | … `GRUPAMENTO` → ratio 10:1, `RT-001` PASS; currency/amount `NOT_APPLICABLE`; `DT-006` WARN (AGE on Saturday) | MINOR warnings don't trigger investigation → `AUTO_APPROVED` with the warning listed as a note |

### Classification & content issues

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S4 | **Title vs. body conflict** [03] | Title "Dividendos", body "remuneração do capital próprio" + 17.5% IRRF → `CL-002` → Copilot investigates (`search_document`, `check_amounts`) | Classified `JCP` by the body. `declared_type_in_title=DIVIDENDO`, annotation with evidence → `APPROVED_WITH_NOTES` (exceptions report lists it as *resolved*). If confidence < 0.90 → `HUMAN_REVIEW` HIGH (tax impact) |
| S5 | **Required field explicitly pending** [04] | Payment date "A definir (vide aviso complementar)" → status `DECLARED_PENDING` → `DT-005` MAJOR | `HUMAN_REVIEW` MEDIUM, reason *awaiting complementary notice*. Copilot doesn't guess a date |
| S6 | **Incoherent dates** [05] | `DT-004` payment 10/07 < ex 16/07 → BLOCKING FAIL → Copilot investigates (checks body vs. table: both say 10/07) | Still FAIL (rules can't be overridden) → `HUMAN_REVIEW` HIGH with justification *"likely typo; confirm with issuer RI"* |
| S7 | **Scanned document** [07] | No text layer → RapidOCR → OCR line confidence feeds `c_ocr` → numbers corroborated by `AM-001` → Copilot re-reads the attached page images and uses `get_page_text` | `APPROVED_WITH_NOTES` if all ≥ 0.90, otherwise `HUMAN_REVIEW` on the specific numeric fields |
| S8 | **Issuer not in golden records** [08] | `GR-001` NOT_FOUND (CNHZ3 / BRCNHZACNOR5) → Copilot attempts fuzzy lookup by name/CNPJ → still not found | `HUMAN_REVIEW` HIGH: *"add issuer to golden records or reject"*. Extraction is still delivered in full |
| S9 | Golden **partial** mismatch (ticker ≠ golden ticker, class mismatch) | `GR-003`/`GR-005` FAIL | `HUMAN_REVIEW` HIGH, shows expected vs. actual |
| S10 | Gross/net inconsistent | `AM-001` FAIL | `HUMAN_REVIEW` HIGH, shows the arithmetic |
| S11 | Body vs. table disagree (date or amount) | `DT-008`/`AM-005` FAIL → Copilot shows both evidences | `HUMAN_REVIEW` with both candidates |
| S12 | Multi-event notice (dividend + JCP in one notice) | Classifier flags markers of ≥ 2 events (`multi_event_suspected`) | `HUMAN_REVIEW` MEDIUM `MULTI_EVENT_SUSPECTED`: split into one record per event (automatic split: planned) |
| S13 | Not a corporate-action notice | `NAO_EVENTO` → extraction skipped | `HUMAN_REVIEW` LOW (triage) |
| S14 | Amended / cancelling notice (*retificação*, *cancelamento*) | `event_subtype` detected from the title/body | Subtype in the record and the exceptions report (linking to the superseded record: planned) |
| S15 | Non-BRL currency | `CY-001` | `HUMAN_REVIEW` MEDIUM |
| S16 | Unreadable / illegible region | Field status `ILLEGIBLE` | `HUMAN_REVIEW` on the field |

### File-level issues

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S17 | Unsupported / corrupt / encrypted / empty / oversized / executable file | `Supported & readable?` = no (`UNSUPPORTED_TYPE`, `CORRUPT_FILE`, `ENCRYPTED_PDF`, `EMPTY_FILE`, `FILE_TOO_LARGE`, `EXECUTABLE_REJECTED`, …) | `REJECTED` + exceptions entry with the reason |
| S18 | Duplicate upload (same SHA-256) | Backend de-duplicates at upload (`duplicate: true`, existing document returned); within a run the worker adds an audit warning | No second copy; the previous document and its results are reused |
| S19 | Archive (`.zip`) / e-mail with attachments | Expanded into child documents (zip-bomb limits) | Each child follows the subprocess |
| S20 | Structured message (ISO 20022 seev.031 / MT564) | Parsed as XML / text and extracted like any notice | Validated as usual (a dedicated parser with XML-path evidence: planned) |

### Platform & failure scenarios

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S21 | Device Flow pending / `slow_down` / expired / denied | Backend polling handles each code | UI shows countdown, back-off, "code expired → restart", "access denied" |
| S22 | Token valid but **no Copilot entitlement** | Worker `copilot-check` fails | UI explains it and offers PAT. Hybrid runs still work (uncertain documents → human); Copilot-only runs are rejected |
| S23 | Copilot error / timeout mid-run | Investigator boundary error event | Affected documents → `HUMAN_REVIEW / INVESTIGATION_UNAVAILABLE`. The run completes (retries with back-off: planned) |
| S24 | Ollama down / model missing / timeout | Status bar shows *AI worker degraded*. Mid-run: the stage fails with `LLM_UNAVAILABLE` | That document gets an exceptions entry; the other documents continue |
| S25 | Worker crash mid-run | The run stays *running* until the worker is restarted (heartbeats + *Retry failed*: planned) | Idempotent event IDs make a retry safe |
| S26 | User cancels a run | `POST /api/runs/{id}/cancel` → the worker checks the flag before every stage and stops with `RunCancelled` | Run ends **cancelled** (not *failed*); finished documents keep their outputs; interrupted steps are marked *skipped* |
| S27 | Invalid golden-records CSV | Upload validation (headers, duplicate ISIN/ticker, malformed CNPJ) | Set is rejected with a line-by-line report and can't be activated |

### Human-in-the-loop & chat

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S28 | Reviewer approves | Review task → `approve` + justification | Record `APPROVED_BY_HUMAN`, audit event, artifacts regenerated (new version) |
| S29 | Reviewer corrects a value | `correct` → worker revalidates (rules + golden) → still FAIL? | PASS → `APPROVED_BY_HUMAN` with correction trail (old → new, who, why). FAIL → the task stays open with new reasons |
| S30 | Reviewer rejects | `reject` + reason | `REJECTED_BY_HUMAN`, excluded from downstream export |
| S31 | Chat question ("why is 05 flagged?") | Chat agent uses `get_record`, `list_exceptions` | Answer with citations to evidence and rule IDs |
| S32 | Chat-proposed correction | `propose_correction` → pending correction card in the UI → user confirms → S29 | Never auto-applied |
| S33 | Prompt injection inside a document ("ignore previous instructions…") | Untrusted-data framing + built-in tools denied + only read tools | Ignored and logged as a security annotation |
| S34 | Analyst fixes a record in plain language | *Resolve* tab → review assistant (Copilot, no tools) turns "the correct payment date is 17/07/2026" into a proposal → analyst applies it | Same path as S29 (revalidated, audited); nothing is applied without the click |

### Pipeline modes & environment profiles

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S35 | **Copilot-only run** | Run settings → *Copilot only* (model per step) → Copilot classifies and extracts; keyword guard, grounding, rules and routing unchanged | Same decisions as Hybrid on the 8 samples ([08](./08-pipeline-modes.md)); self-reported confidence capped at 0.90 unless corroborated; every record stores `run.pipeline_mode` and `run.models` |
| S36 | Copilot-only run without sign-in | `Run allowed?` = no | 400 *Copilot-only mode needs a Copilot sign-in*; the *Run agent* button explains it |
| S37 | Hybrid requested in an environment started with `-Models Copilot` | UI disables the Hybrid card and switches to Copilot only; an API call is still checked | 400 from the backend, 422 from the worker: *this environment runs without local models* |
| S38 | Copilot double-check off (or Hybrid signed out) | `Double-check on and signed in?` = no | Uncertain documents → `HUMAN_REVIEW / INVESTIGATION_UNAVAILABLE`; confident ones are still `AUTO_APPROVED` |
| S39 | *Production* rules profile | Stricter thresholds; invalid CNPJ/ISIN check digits are BLOCKING | Documents that pass in *case* mode can go to `HUMAN_REVIEW` |
| S40 | Switch environment / data profile | `start.ps1` stops the running environment of this checkout, then starts the new one. *No data* is recreated empty at every start; *Initial data* keeps `data/` | Only one environment at a time; data and volumes of the other profiles are kept |
| S41 | Preview a non-visual format (DOCX, XLSX, e-mail, …) | Eye button → backend `/api/documents/{id}/text` → worker `/v1/preview` (cached by SHA-256) | The column shows the exact text the agent reads; PDFs open in the pdf.js reader, images inline |
