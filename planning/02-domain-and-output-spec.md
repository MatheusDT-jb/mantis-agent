# 02 — Domain & Output Specification

This is the contract between the AI worker, the backend, the UI, and the evaluators. Every threshold here is a **documented assumption** (the case asks for these explicitly) and lives in a versioned config file (`ai-worker/config/policy.yaml`), not in code.

---

## 1. Event taxonomy

The classifier picks from a closed set (`enum`). What distinguishes each type, and why it matters downstream:

| `event_type` | PT term(s) in notices | Distinguishing signals | Downstream treatment |
|---|---|---|---|
| `DIVIDENDO` | dividendos, dividendos intercalares/intermediários, "à conta de reservas de lucros" | Distribution of profits; since 2026 (Lei 15.270/2025) **10% IRRF only on the portion above R$ 50k/month per beneficiary** → no fixed per-share net value | Cash event; per-share **net is NOT computable** from the notice (depends on holder) |
| `JCP` | juros sobre o capital próprio, **remuneração do capital próprio**, "art. 9º Lei 9.249/95", TJLP, imputado ao dividendo mínimo | **IRRF 17.5% on gross** (2026+), always has gross and usually net per share | Cash event, net = gross × (1 − 17.5%); tax-deductible for the issuer → **misclassifying JCP as dividend changes taxation** |
| `BONIFICACAO` | bonificação em ações, capitalização de reservas | New shares at ratio *1 new : N held*; **custo atribuído** (tax cost basis) per share | Stock event; credit date, fractions auctioned |
| `GRUPAMENTO` | grupamento, **inplit**, reverse split | *N existing → 1* (N > 1); fraction adjustment window | Stock event; position ÷ N; no cash value/currency |
| `DESDOBRAMENTO` | desdobramento, split | *1 → N* | Stock event; position × N |
| `SUBSCRICAO` | direito de subscrição, aumento de capital por subscrição | Subscription price, period, ratio | Rights event |
| `AMORTIZACAO` | amortização de ações / cotas | Capital return | Cash event, specific taxation |
| `RENDIMENTO` | rendimentos (FII/fundos) | Fund income distribution | Cash event (funds) |
| `RESTITUICAO_CAPITAL` | redução de capital com restituição | Capital reduction | Cash event, cost-basis impact |
| `OUTRO` | anything else that is a corporate action | Not covered above | Always human review |
| `NAO_EVENTO` | not a corporate-action notice | E.g. fato relevante with no event, spam, wrong file | Always human triage |

Optional `event_subtype` captures nuance without breaking the enum: `INTERCALAR`, `INTERMEDIARIO`, `COMPLEMENTAR`, `RETIFICACAO` (amended notice), `CANCELAMENTO`.

**Title vs. body conflict rule.** The body (legal basis, tax rate, wording) is authoritative over the title. When they disagree (sample `03`: titled *Distribuição de Dividendos* but the body describes *remuneração do capital próprio* + 17.5% IRRF), the record keeps `declared_type_in_title` and sets `classification.conflict = true`, which **always triggers a Copilot investigation**.

**Multi-event notices.** One notice may announce several events (for example, dividend + JCP). The worker splits it into one record per event, `record_id = <doc_id>#<n>`, all pointing at the same source.

---

## 2. Fields

### 2.1 Common fields (all event types)

| Field | Type | Notes / normalization |
|---|---|---|
| `issuer_name` | string | As written; `normalized_value` = golden-record name if matched |
| `issuer_cnpj` | string `99.999.999/9999-99` | Checksum validated (CNPJ check digits) |
| `isin` | string(12) | Upper-case. ISIN check digit computed (see rule `ID-002`) |
| `ticker` | string | `^[A-Z]{4}\d{1,2}$`; suffix → class (3 = ON, 4 = PN, 5/6 = PNA/PNB, 11 = UNIT) |
| `share_class` | enum `ON, PN, PNA, PNB, UNIT` | From text or ticker suffix |
| `event_type` | enum (§1) | From the classifier |
| `approval_body` | enum `RCA, AGO, AGE, AGOE, DIRETORIA` | Board vs. shareholders' meeting |
| `approval_date` | date ISO-8601 | *Data de aprovação / reunião* |
| `record_date` | date | *Data-base / "data com"* |
| `ex_date` | date | *Data "ex"* |
| `currency` | ISO-4217 | Default `BRL` when `R$` appears; `null`/`NOT_APPLICABLE` for stock events |
| `notice_date` | date | Date at the bottom (*São Paulo, dd de mmmm de aaaa*) |
| `signatory` | string | DRI name (traceability only) |

### 2.2 Type-specific fields

| Type | Required | Optional |
|---|---|---|
| `DIVIDENDO` | `gross_amount_per_share`, `payment_date` | `withholding_tax_rule` (text), `fiscal_year_reference`, `source_reserve` |
| `JCP` | `gross_amount_per_share`, `withholding_tax_rate`, `payment_date` | `net_amount_per_share`, `imputed_to_mandatory_dividend` (bool) |
| `BONIFICACAO` | `ratio` {`new`, `held`}, `cost_basis_per_share` | `credit_date`, `percentage` |
| `GRUPAMENTO` / `DESDOBRAMENTO` | `ratio` {`from`, `to`} | `first_trading_date_adjusted`, `fraction_adjustment_period` {`start`, `end`} |
| `SUBSCRICAO` | `ratio`, `subscription_price`, `subscription_period` | `rights_trading_period` |

Every field value carries a **status**:

| `status` | Meaning |
|---|---|
| `EXTRACTED` | Found and grounded in the source |
| `INFERRED` | Derived deterministically (for example, `share_class` from ticker suffix, `currency` from `R$`). Formula is shown |
| `DECLARED_PENDING` | The document **explicitly says** it will be defined later (sample `04`: "A definir") |
| `MISSING` | Required for this type but not found |
| `NOT_APPLICABLE` | Not applicable to this event type (for example, currency in a grupamento) |
| `ILLEGIBLE` | Present but unreadable (OCR confidence too low) |

---

## 3. Coherence & validation rules

Rules are deterministic Python functions exposed **both** to the pipeline and as **tools** for the Copilot investigator (function calling). Each produces `PASS | WARN | FAIL | SKIPPED` with `severity` `BLOCKING | MAJOR | MINOR`.

### 3.1 Reference data (golden records)

| ID | Rule | Severity |
|---|---|---|
| `GR-001` | Issuer found in the golden records (match by ISIN → ticker → CNPJ → fuzzy name ≥ 0.92) | BLOCKING if not found |
| `GR-002` | ISIN in doc == golden ISIN for that issuer | BLOCKING |
| `GR-003` | Ticker in doc == golden ticker | BLOCKING |
| `GR-004` | CNPJ in doc == golden CNPJ | MAJOR |
| `GR-005` | Share class (doc / ticker suffix) == golden `classe` | MAJOR |
| `GR-006` | Golden `status == ativo` | MAJOR |
| `GR-007` | Issuer name similarity (normalized, accent-insensitive) ≥ 0.92 | MINOR |

### 3.2 Identifier integrity

| ID | Rule | Severity |
|---|---|---|
| `ID-001` | CNPJ check digits valid | **Configurable** (MINOR in `case`, MAJOR in `production`) |
| `ID-002` | ISIN check digit (ISO 6166 / Luhn) valid | **Configurable**. See the assumption below |
| `ID-003` | ISIN country prefix `BR` and ISIN issuer code consistent with ticker root (`BRTIET…` ↔ `TIET3`) | MINOR |
| `ID-004` | Share class consistent with the ticker suffix (3 = ON, 4 = PN, 11 = UNIT) | MAJOR |

> **Assumption:** every ISIN **and every CNPJ** in the synthetic batch (and in `golden_records.csv`) **fails** its check digit (verified during implementation; real ISINs such as `BRPETRACNPR6` pass). `ID-001`/`ID-002` are therefore `WARN/MINOR` in the `case` policy profile and `MAJOR`/`BLOCKING` in the `production` profile. Without this, every document would be blocked.

### 3.3 Dates

| ID | Rule | Severity |
|---|---|---|
| `DT-001` | `approval_date ≤ record_date` | BLOCKING |
| `DT-002` | `record_date < ex_date` | BLOCKING |
| `DT-003` | `ex_date` == **next B3 trading day** after `record_date` (B3 calendar, `exchange_calendars` XBSP + national holidays) | MAJOR |
| `DT-004` | `payment_date ≥ ex_date` (cash events) | BLOCKING |
| `DT-005` | `payment_date` present for cash events, or status `DECLARED_PENDING` | BLOCKING if `MISSING`, MAJOR if `DECLARED_PENDING` |
| `DT-006` | `approval_date` on a business day | MINOR (sample `06` AGE on a Saturday, sample `08` AGE on Corpus Christi) |
| `DT-007` | `notice_date ≥ approval_date` | MINOR |
| `DT-008` | Dates in body text == dates in summary table (when both exist) | MAJOR |
| `DT-009` | Grupamento: `first_trading_date_adjusted` == next trading day after `record_date`; fraction window start == first adjusted trading day | MAJOR |

### 3.4 Amounts & ratios

| ID | Rule | Severity |
|---|---|---|
| `AM-001` | JCP: `net == round(gross × (1 − rate), 10)` (tolerance 1e-9) | BLOCKING |
| `AM-002` | JCP: `withholding_tax_rate == 17.5%` (2026+ legislation) unless the notice states immunity rules | MAJOR |
| `AM-003` | Dividend: if a per-share *net* is stated, flag it (it is holder-dependent since 2026) | MINOR |
| `AM-004` | Amount > 0 and ≤ configurable sanity cap (for example, R$ 100/share) | MAJOR |
| `AM-005` | Amount in body text == amount in table (when both exist) | MAJOR |
| `RT-001` | Grupamento ratio `from > to`; desdobramento `from < to` | BLOCKING |
| `RT-002` | Bonificação: stated `percentage == new/held × 100` (1/20 = 5%) | MAJOR |
| `CY-001` | Currency = BRL for B3 ordinary shares; non-BRL flagged | MAJOR |

### 3.5 Classification

| ID | Rule | Severity |
|---|---|---|
| `CL-001` | JCP requires a JCP marker (Lei 9.249/95, "capital próprio", 15%/17.5% IRRF) | MAJOR |
| `CL-002` | Title-declared type == body-classified type | MAJOR (forces investigation) |
| `CL-003` | Type-required fields present (§2.2) | BLOCKING per missing field |

---

## 4. Confidence model

Each field gets a decomposed confidence. **All components are stored**, so the final number is auditable.

| Component | Source | How |
|---|---|---|
| `c_llm` | Llama (Ollama `logprobs=true`, `top_logprobs=5`) | Align generated JSON tokens to each value's character span. `c_llm = exp(mean(logprob))` over the value tokens (geometric mean). Also store `min_token_p` and the top alternative at the weakest token (for example, `0,4275` vs `0,4725`) |
| `c_evidence` | Grounding step | 1.0 = exact normalized match in source span. 0.8 = fuzzy (whitespace/format). 0.0 = **not found → value cannot be EXTRACTED** (hallucination guard, capped at 0.30) |
| `c_ocr` | OCR engine | Mean word confidence over the evidence span; 1.0 for native text layers |
| `c_rules` | Validation | 1.0 if all rules touching the field pass; 0.85 on WARN; **cap 0.50 on FAIL** |
| `c_cross` | Corroboration | Bonus when independent checks agree: body == table, net == gross × (1 − rate), ticker root == ISIN root. Up to +0.05, never above the cap |

```
c_field = min( cap_rules , c_llm × c_evidence × c_ocr ) + c_cross      (clamped to [0, 1])
```

**Classification confidence** = the **Laya** decision model's temperature-calibrated probability for its chosen label (`config/laya_calibration.json`), × 0.7 when the deterministic keyword classifier disagrees. When Laya is not confident (< 0.90) and strong body markers (legal basis, tax; score ≥ 4) indicate another type, the markers set the label with confidence `max(p_laya(markers), 1 − p_laya(top)) × 0.7`. Without Laya, the markers decide with confidence capped at 0.6 (always investigated). No generative model is used for classification.

**Document confidence** = min over *required* fields (weakest-link). Optional fields are reported but don't drive routing.

**Copilot investigation result** (`c_investigation`) may **replace** `c_llm × c_evidence` for a field only if the agent returns a verdict with ≥ 1 cited evidence span that the worker re-verifies programmatically. A `CONFIRMED` verdict never lowers the prior certainty (doubt must be expressed as `UNRESOLVED`). It can never lift a field above `cap_rules` (a failed BLOCKING rule stays capped at 0.50).

> **Calibration plan:** thresholds start at the values below. Phase 9 runs the evaluation set (8 samples + synthetic perturbations) and reports a reliability diagram (expected vs. observed accuracy per confidence bucket) to adjust them.

---

## 5. Uncertainty routing policy

| Stage | Condition | Action |
|---|---|---|
| After Llama + rules | All required fields `c ≥ 0.90`, no MAJOR/BLOCKING WARN or FAIL, no classification conflict | `AUTO_APPROVED` (no Copilot call). MINOR warnings are listed as notes |
| | Any required field `< 0.90`, any MAJOR/BLOCKING WARN or FAIL, conflict, OCR doc, or golden mismatch | **Copilot investigation** |
| After Copilot | All required fields `c ≥ 0.90` and no BLOCKING FAIL | `APPROVED_WITH_NOTES` (annotations kept) |
| | Any required field still `< 0.90`, **or** any BLOCKING FAIL (rules can't be overridden), **or** `DECLARED_PENDING` required field | `HUMAN_REVIEW` with priority + justification |
| Errors | Unsupported/corrupt/encrypted file | `REJECTED` (exception report, no record) |
| | Copilot unavailable after retries | `HUMAN_REVIEW` reason `INVESTIGATION_UNAVAILABLE` |
| | Not a corporate-action notice | `HUMAN_REVIEW` reason `NOT_A_CORPORATE_ACTION` |

**Priority:** `HIGH` = BLOCKING rule or tax-relevant classification doubt, `MEDIUM` = missing/pending required field, `LOW` = MINOR warnings only.

**Justification** is always generated in two layers: (1) **machine reasons** (rule IDs, thresholds, numbers), deterministic and reproducible; (2) a **natural-language summary** written by Copilot that may only reference those reasons.

---

## 6. Output — one JSON per document

File: `output/<doc_stem>.json` (or `<doc_stem>#<n>.json` for multi-event). JSON Schema at `ai-worker/schemas/corporate_action_record.schema.json` (version `1.0.0`).

```jsonc
{
  "schema_version": "1.0.0",
  "record_id": "03_siderurgica_paranaense_proventos#1",
  "document": {
    "file_name": "03_siderurgica_paranaense_proventos.pdf",
    "sha256": "…",
    "mime_type": "application/pdf",
    "pages": 1,
    "source_kind": "NATIVE_PDF",            // NATIVE_PDF | SCANNED_PDF | DOCX | XLSX | EMAIL | IMAGE | ISO20022 | …
    "parser": "pypdfium2",                   // or docling+rapidocr
    "ocr_mean_confidence": null
  },
  "run": {
    "run_id": "…", "processed_at": "2026-11-09T10:00:00-03:00",
    "pipeline_version": "1.0.0", "policy_profile": "case",
    "models": { "extractor": "llama3.1:8b-instruct-q4_K_M@ollama", "investigator": "copilot:<model>" },
    "golden_records": { "set_id": "default", "version": 1, "sha256": "…" }
  },
  "classification": {
    "event_type": "JCP",
    "event_subtype": null,
    "declared_type_in_title": "DIVIDENDO",
    "conflict": true,
    "confidence": 0.96,
    "alternatives": [{ "event_type": "DIVIDENDO", "p": 0.03 }],
    "justification": "Body describes 'remuneração do capital próprio' limited to TJLP, 17.5% IRRF and imputation to mandatory dividend → JCP (Lei 9.249/95). Title says 'Dividendos'.",
    "evidence": [{ "page": 1, "quote": "remuneração do capital próprio", "bbox": [72, 210, 260, 224], "char_span": [412, 442] }],
    "tax_treatment_note": "IRRF 17.5% on gross; net per share computable."
  },
  "fields": {
    "gross_amount_per_share": {
      "value": "0.0921500000", "raw_text": "R$ 0,0921500000", "status": "EXTRACTED",
      "unit": "BRL/share",
      "confidence": { "final": 0.99, "llm": 0.995, "min_token_p": 0.97, "evidence": 1.0, "ocr": 1.0, "rules": 1.0, "cross": 0.0, "investigation": null },
      "evidence": [{ "page": 1, "quote": "Valor bruto por ação ON R$ 0,0921500000", "bbox": [], "char_span": [] }],
      "rules_applied": ["AM-001", "AM-004"],
      "annotations": [],
      "needs_review": false, "review_reason": null
    }
    // … every field from §2, including NOT_APPLICABLE ones (explicit > implicit)
  },
  "validation": {
    "golden_record": {
      "status": "MATCH",                     // MATCH | PARTIAL | NOT_FOUND
      "matched_by": "ISIN",
      "record": { "emissor": "Companhia Siderúrgica Paranaense S.A.", "isin": "BRCSPRACNOR1", "ticker": "CSPR3", "classe": "ON", "status": "ativo" },
      "checks": [{ "rule_id": "GR-002", "field": "isin", "expected": "BRCSPRACNOR1", "actual": "BRCSPRACNOR1", "result": "PASS" }]
    },
    "rules": [{ "rule_id": "AM-001", "result": "PASS", "severity": "BLOCKING", "details": "0.09215 × 0.825 = 0.0760237500 == 0.0760237500" }]
  },
  "investigation": {
    "triggered": true,
    "trigger_reasons": ["CL-002 title/body conflict"],
    "agent": "copilot", "session_id": "…",
    "tool_calls": [{ "tool": "search_document", "args": { "query": "capital próprio" }, "result_summary": "2 hits p1" }],
    "verdicts": [{ "field": "event_type", "verdict": "CONFIRMED", "confidence_after": 0.97, "evidence_refs": [0] }],
    "summary": "…"
  },
  "routing": {
    "decision": "APPROVED_WITH_NOTES",       // AUTO_APPROVED | APPROVED_WITH_NOTES | HUMAN_REVIEW | REJECTED
    "priority": "MEDIUM",
    "reasons": [{ "code": "CL-002", "field": "event_type", "message": "Title says Dividendos; body is JCP. Classified by body." }],
    "justification": "…",
    "review_items": []
  },
  "audit": {
    "prompt_versions": { "classify": "v3", "extract.JCP": "v2", "investigate": "v1" },
    "timings_ms": { "parse": 120, "classify": 900, "extract": 2100, "validate": 15, "investigate": 8400 },
    "trace_id": "otel-trace-id"
  }
}
```

### Exceptions report

`output/exceptions_report.md` (human) + `output/exceptions_report.csv` (machine), **short**: one line per exception, sorted by priority.

| Doc | Decision | Priority | Field | Rule | Issue | Suggested action |
|---|---|---|---|---|---|---|
| 05_aurora… | HUMAN_REVIEW | HIGH | payment_date | DT-004 | Payment 10/07/2026 is before ex-date 16/07/2026 | Confirm with issuer RI; likely typo |

Plus a run header (counts per decision, golden records version, model versions) and `output/run_manifest.json` (hashes of all inputs/outputs for reproducibility).

---

## 7. Expected results for the sample batch (evaluation set)

This table is the **acceptance test** for the pipeline (Phase 1 encodes it as `ai-worker/tests/eval/expected/*.json`).

| # | Document | Type | Key facts | Traps / rules hit | Expected routing |
|---|---|---|---|---|---|
| 01 | Energética Vale do Tietê | `DIVIDENDO` | TIET3 / BRTIETACNOR3, R$ 0,4275 gross, RCA 28/05, com 12/06, ex 15/06, pay 03/07/2026 | New 10%-above-R$50k IRRF rule → **no per-share net** (don't invent one) | `AUTO_APPROVED` |
| 02 | Banco Meridional | `JCP` | BMRD4 / PN, gross 0,1738420000, IRRF 17,5%, net 0,1434196500, com 16/06, ex 17/06, pay 14/08 | `AM-001` passes exactly | `AUTO_APPROVED` |
| 03 | Siderúrgica Paranaense | `JCP` (title says *Dividendos*) | CSPR3, gross 0,09215, net 0,07602375, com 19/06, ex 22/06, pay 11/09 | **`CL-002` conflict** → investigation. No explicit approval date in table (comes from body: 05/06) | `APPROVED_WITH_NOTES` (or `HUMAN_REVIEW` if post-investigation < 0.90) |
| 04 | Rede Varejo | `JCP` | RVBR3, gross 0,205, net 0,169125, com 23/06, ex 24/06 | **Payment date "A definir"** → `DECLARED_PENDING` (`DT-005`) | `HUMAN_REVIEW` (MEDIUM): await complementary notice |
| 05 | Aurora Saneamento | `DIVIDENDO` / `INTERCALAR` | AURS3, 0,31, com 15/07, ex 16/07, **pay 10/07** | **`DT-004` FAIL**: payment before ex-date | `HUMAN_REVIEW` (HIGH) |
| 06 | Petroquímica Litoral | `GRUPAMENTO` | PQLT3, 10:1, base 26/06, grouped trading 29/06, fractions 29/06–28/07, AGE 30/05 | Currency/amount `NOT_APPLICABLE`. `DT-006` WARN (AGE on Saturday) | `AUTO_APPROVED` (MINOR warn noted) |
| 07 | Telecom Norte (**scan**) | `JCP` | TLNR4 / PN, gross 0,11243, IRRF 17,5%, net 0,0927547500, RCA 06/06, com 22/06, ex 23/06, pay 21/08 | No text layer → **OCR**. `AM-001` corroborates the numbers. The filename is **not** evidence | `APPROVED_WITH_NOTES` if OCR conf ≥ threshold, else `HUMAN_REVIEW` on numeric fields |
| 08 | Construtora Horizonte | `BONIFICACAO` | CNHZ3 / BRCNHZACNOR5, 1:20 (5%), custo R$ 7,82, com 18/06, ex 19/06, credit 26/06 | **Issuer not in golden records** (`GR-001` FAIL). `DT-006` WARN (AGE 04/06/2026 = Corpus Christi) | `HUMAN_REVIEW` (HIGH) |

---

## 8. Supported input formats

The parser registry picks a handler by **content sniffing** (magic bytes via `filetype`/`python-magic`), not by extension.

| Family | Extensions | Handler (fast path → heavy path) |
|---|---|---|
| PDF native | `.pdf` | `pypdfium2` text + positions → Docling for complex tables |
| PDF scanned / images | `.pdf` (no text layer), `.png`, `.jpg`, `.tif/.tiff` (multi-page), `.bmp`, `.webp` | Docling + **RapidOCR** (ONNX, light) → optional Llama-vision re-read of low-confidence regions |
| Word processing | `.docx`, `.odt`, `.rtf`, `.doc` | `python-docx` / Docling; legacy `.doc`/`.rtf` via LibreOffice headless (Production-style image only) |
| Spreadsheets | `.xlsx`, `.xlsm`, `.xls`, `.ods`, `.csv`, `.tsv` | `openpyxl`/`pandas` (+ `xlrd`, `odfpy`). Each row may be one event |
| Text / markup | `.txt`, `.md`, `.html/.htm`, `.xml`, `.json` | Native readers. HTML via `selectolax` |
| E-mail | `.eml`, `.msg` | stdlib `email` / `extract-msg`; body + **recursive attachments** |
| Presentations | `.pptx` | Docling |
| Market messaging | ISO 20022 **`seev.031`** (CA notification) `.xml`, SWIFT **MT564** text | Dedicated structured parsers (high confidence, no LLM extraction needed for tagged fields) |
| Archives | `.zip` | Unpacked (zip-bomb limits), each entry processed |

Rejected with a reason: encrypted PDFs without a password, files over the size limit, executable/unknown types, corrupt files.
