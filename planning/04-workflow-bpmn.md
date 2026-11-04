# 04 — Workflow (BPMN) & Case Scenarios

Two BPMN-style diagrams (draw.io, with BPMN 2.0 shapes):

| Diagram | Scope |
|---|---|
| [diagrams/workflow-run-bpmn.drawio](./diagrams/workflow-run-bpmn.drawio) | **Run level.** Lanes: Operator · Frontend · Backend · AI Worker · Human Reviewer |
| [diagrams/workflow-document-bpmn.drawio](./diagrams/workflow-document-bpmn.drawio) | **Per-document subprocess** (multi-instance, one per document). Lanes: Parsing & OCR · Llama (Ollama) · Validation tools · Copilot investigator · Routing & output |
| [diagrams/document-journey.drawio](./diagrams/document-journey.drawio) | **Document journey** (overview). One notice from upload to decision, with the technology at each step: format detection (filetype), text/OCR (pypdfium2, RapidOCR), type decision (Llama + keywords + Laya), extraction (Llama), grounding (rapidfuzz), validation (golden records + rules), confidence, Copilot investigation, routing, outputs |

Notation: rounded rectangles = tasks (👤 user task, ⚙ service task), diamonds = exclusive gateways, thin circle = start, thick circle = end, circle on a task border = boundary (error) event, dashed arrow = message/data flow. Green labels are *yes/success* branches, red labels are *no/failure* branches.

---

## 1. Run-level process (summary)

```mermaid
flowchart LR
  s((Start)) --> signin[Sign in<br/>Device Flow / PAT] --> upload[Upload docs +<br/>golden records] --> start[Start run]
  start --> dispatch[Backend: create run,<br/>dispatch job]
  dispatch --> perdoc[[Per-document subprocess ×N]]
  perdoc --> batch[Batch checks:<br/>duplicates, multi-event]
  batch --> emit[Write JSONs +<br/>exceptions report]
  emit --> persist[Persist + SignalR push]
  persist --> g{Any HUMAN_REVIEW?}
  g -- no --> art[Build artifacts zip]
  g -- yes --> review[👤 Review flagged fields]
  review --> d{Decision}
  d -- approve / reject --> art
  d -- correct --> reval[Revalidate corrected record] --> art
  art --> popup[Completion pop-up +<br/>chat summary]
  popup --> dl[👤 Download package] --> e((End))
  popup --> chat[👤 Chat: ask / explain /<br/>propose corrections] --> e
```

## 2. Per-document subprocess (summary)

```mermaid
flowchart LR
  s((Document<br/>received)) --> r{Supported &<br/>readable?}
  r -- no --> rej[REJECTED:<br/>exception entry]
  r -- yes --> t{Text layer?}
  t -- no --> ocr[OCR + word confidence]
  t -- yes --> lay[Layout parse +<br/>evidence index]
  ocr --> lay
  lay --> cls[Laya + keyword markers:<br/>classify, calibrated p]
  cls --> ca{Corporate-action<br/>notice?}
  ca -- no --> nca[HUMAN_REVIEW:<br/>NOT_A_CORPORATE_ACTION]
  ca -- yes --> ext[Llama: split multi-event,<br/>extract per type + logprobs]
  ext --> grd[Ground values<br/>to source spans]
  grd --> gr[Golden-record lookup]
  gr --> rules[Coherence rules]
  rules --> conf[Confidence fusion]
  conf --> ok{All ≥ 0.90 and<br/>no rule issue?}
  ok -- yes --> auto[AUTO_APPROVED]
  ok -- no --> inv[Copilot: investigate<br/>with tools]
  inv -. Copilot unavailable .-> hu[HUMAN_REVIEW:<br/>INVESTIGATION_UNAVAILABLE]
  inv --> ann[Annotate verdicts;<br/>re-verify evidence]
  ann --> ok2{≥ 0.90 and no<br/>BLOCKING fail?}
  ok2 -- yes --> notes[APPROVED_WITH_NOTES]
  ok2 -- no --> hr[HUMAN_REVIEW<br/>+ justification]
  rej & nca & auto & hu & notes & hr --> out[Emit record JSON +<br/>exceptions entry] --> e((End))
```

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
| S7 | **Scanned document** [07] | No text layer → OCR (deskew) → OCR word confidence feeds `c_ocr` → numbers corroborated by `AM-001` → Copilot re-reads the low-confidence regions with `get_page_image` | `APPROVED_WITH_NOTES` if all ≥ 0.90, otherwise `HUMAN_REVIEW` on the specific numeric fields |
| S8 | **Issuer not in golden records** [08] | `GR-001` NOT_FOUND (CNHZ3 / BRCNHZACNOR5) → Copilot attempts fuzzy lookup by name/CNPJ → still not found | `HUMAN_REVIEW` HIGH: *"add issuer to golden records or reject"*. Extraction is still delivered in full |
| S9 | Golden **partial** mismatch (ticker ≠ golden ticker, class mismatch) | `GR-003`/`GR-005` FAIL | `HUMAN_REVIEW` HIGH, shows expected vs. actual |
| S10 | Gross/net inconsistent | `AM-001` FAIL | `HUMAN_REVIEW` HIGH, shows the arithmetic |
| S11 | Body vs. table disagree (date or amount) | `DT-008`/`AM-005` FAIL → Copilot shows both evidences | `HUMAN_REVIEW` with both candidates |
| S12 | Multi-event notice (dividend + JCP in one notice) | Classifier detects ≥ 2 events → split → `#1`, `#2` records (each runs the same subprocess) | Two JSONs, linked by `document.sha256` |
| S13 | Not a corporate-action notice | `NAO_EVENTO` | `HUMAN_REVIEW` LOW (triage) |
| S14 | Amended / cancelling notice (*retificação*, *cancelamento*) | `event_subtype` set → batch check links it to a prior record (same issuer + type + record date) | `HUMAN_REVIEW` MEDIUM with link to the superseded record |
| S15 | Non-BRL currency | `CY-001` | `HUMAN_REVIEW` MEDIUM |
| S16 | Unreadable / illegible region | Field status `ILLEGIBLE` | `HUMAN_REVIEW` on the field |

### File-level issues

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S17 | Unsupported / corrupt / encrypted / oversized file | `Supported & readable?` = no | `REJECTED` + exceptions entry (no record JSON beyond a stub with the reason) |
| S18 | Duplicate upload (same SHA-256) | Backend dedupes at upload, and the batch check flags duplicates across runs | Reuses the previous result (link), no reprocessing |
| S19 | Archive (`.zip`) / e-mail with attachments | Expanded into child documents (zip-bomb limits) | Each child follows the subprocess. The parent links its children |
| S20 | Structured message (ISO 20022 seev.031 / MT564) | Dedicated parser → fields `EXTRACTED` with evidence = XML path / MT tag | Usually `AUTO_APPROVED` (still validated) |

### Platform & failure scenarios

| # | Scenario | Path | Outcome |
|---|---|---|---|
| S21 | Device Flow pending / `slow_down` / expired / denied | Backend polling handles each code | UI shows countdown, back-off, "code expired → restart", "access denied" |
| S22 | Token valid but **no Copilot entitlement** | Worker `copilot-check` fails | UI explains and offers PAT. Runs are still possible in *no-Copilot* mode (investigation → human) |
| S23 | Copilot rate-limited / unavailable mid-run | Retries with back-off → circuit breaker → boundary error event | Affected docs → `HUMAN_REVIEW / INVESTIGATION_UNAVAILABLE`. The run completes |
| S24 | Ollama down / model missing / timeout | Health check blocks the run start. Mid-run: retry ×3 → document `FAILED` | Exceptions entry. Other documents continue |
| S25 | Worker crash mid-run | Backend detects missing heartbeats → marks steps `FAILED`, *Retry failed* button | Idempotent event IDs make the retry safe |
| S26 | User cancels a run | `POST /api/runs/{id}/cancel` → worker stops after the current node | Partial artifacts marked `CANCELLED` |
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
