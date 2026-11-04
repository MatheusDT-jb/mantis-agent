# 07 — Laya-first pipeline (no Ollama)

Replace the local Llama/Ollama model with a pipeline built on deterministic candidates, **Laya** and **Copilot**:

`parse (text layer / RapidOCR) → classify (Laya) → extract (regex candidates + Laya picks) → validate (rules + golden record) → decide (Copilot, when uncertain) → route`

**Decision:** the trade-off below is accepted. Llama handled unusual wording for free. Without it, anything the regex candidates miss goes to Copilot (paid) or human review.

## 1. The gap to close

| Job | Done today by | Without Ollama |
|---|---|---|
| Reading text | PDF text layer; **RapidOCR** for scans | No change |
| Classification | Llama proposes; keywords can override; Laya only adjusts the confidence | **Laya decides**; keywords become a cross-check |
| **Field extraction** (dates, amounts, ISIN…) | **Llama** ([extract.py](../ai-worker/core/extract.py)) | **Needs a replacement.** RapidOCR gives text, not field values |
| Field confidence | Llama token probabilities × evidence × OCR ([confidence.py](../ai-worker/core/confidence.py)) | Laya's calibrated probability replaces the Llama part |

### How Laya replaces Llama for extraction
Laya cannot generate values. But its `choice` questions accept options built at runtime (confirmed in the installed `laya` package; types are `choice`, `score`, `noul`). So extraction becomes candidate selection:

1. Regex finds every candidate in the text, each with its surrounding context: every date, `R$` amount, `%`, ISIN/ticker/CNPJ and ratio.
2. Laya answers questions such as "Which of these is the *data com*?", with the candidates plus a `NOT_STATED` option.

Every value is grounded in the source (no hallucination is possible) and comes with a probability. It needs no GPU and has no per-use cost.

## 2. Implementation phases

### Phase 0 — Baseline
- Run `cae eval` on the 8 documents with the current Llama pipeline and save the scores (field accuracy, classification, routing, hallucination check).
- Every later phase must match or beat that baseline.

### Phase 1 — Laya becomes the classifier ([classify.py](../ai-worker/core/classify.py))
- The event type is Laya's top answer; the confidence is its calibrated probability. The alternatives come from Laya's distribution.
- The keyword classifier no longer overrides the result. When it disagrees strongly, it lowers the confidence and raises `CLASSIFICATION_CONFLICT`, so the document goes to Copilot.
- The type declared in the title and the multi-event check switch to keywords and regex only (today they partly come from Llama).
- If Laya fails to load, classification falls back to keywords at reduced confidence, which always triggers investigation.

### Phase 2 — Candidate generation (new `core/candidates.py`)
- One regex finder per field kind (date, amount, rate, ratio, period, identifiers), reusing `_CORE_RX`, `_regex_candidates` and the `normalize` parsers.
- Values written next to a known label win first ("Data com:", "Valor bruto por ação:", rows of the summary table).
- Issuer name comes from the golden record matched by CNPJ/ISIN, falling back to the "… S.A." line.

### Phase 3 — Laya picks the values (new `core/extract_laya.py`)
- One batched `choice` question per applicable field, using `predict_batch` to share the processing.
- Each option shows the candidate value with roughly 120 characters of context, plus a `NOT_STATED` option.
- Rules for using the answer:
  - A field with exactly one candidate and a label anchor skips Laya.
  - If the top choice is `NOT_STATED`, the field is `MISSING`.
  - If the top two options are close, the field gets low confidence, which triggers Copilot.
- Keep `build_fields`, grounding, `_infer` and the hallucination guard.
- `ConfidenceBreakdown` gets a new `selector` value (Laya's p) that replaces `llm`.
- Extend `tests/eval/calibrate_laya.py` with a temperature per field kind.
  - **Risk:** 8 labeled documents is a very small calibration set. Start with conservative temperatures and let Copilot handle the borderline cases.

### Phase 4 — Copilot as the decider ([copilot_investigator.py](../ai-worker/agents/copilot_investigator.py), [pipeline.py](../ai-worker/core/pipeline.py))
- The prompt shows Laya's candidates and probabilities instead of the Llama output.
- Copilot keeps today's safeguards: its quotes must be verbatim and are re-checked, and it cannot override a failed rule.
- New policy flag in [policy.yaml](../ai-worker/config/policy.yaml): `copilot_mode: on_uncertainty | always`.
  - **Default `on_uncertainty`:** Copilot only sees documents that hit a trigger. This is cheaper and is what the telemetry cost-per-document metric measures.
  - **`always`:** Copilot reviews every document, at a higher cost.
- Without Copilot sign-in, uncertain documents go to human review, as they do today.
- `_merge_verdicts` uses `selector` instead of `llm`.

### Phase 5 — Remove Ollama
- Delete [ollama_client.py](../ai-worker/core/llm/ollama_client.py), `run_llm_extraction` and `refine_uncertain`; remove the `ollama` dependency from [pyproject.toml](../ai-worker/pyproject.toml).
- [main.py](../ai-worker/app/main.py) and [cli.py](../ai-worker/app/cli.py): the health check, `--model` and status report Laya instead of Ollama.
- [AppHost.cs](../aspire/AppHost/AppHost.cs): remove the Ollama container, GPU support, `OLLAMA_HOST` and `CAE_LLM_MODEL`. Also update the start scripts.
- Frontend status bar and review drawer: show "Laya" instead of the Ollama model, and drop the Llama token-probability fields.

### Phase 6 — Schema and docs
- Bump `schema_version` to 1.1.0 and regenerate the JSON schema.
- New fields `confidence.selector` and `classification.candidates`; the `llm*` fields become deprecated and are left empty.
- Update README, ARCHITECTURE, `planning/01`–`05`, the diagrams, and [06-telemetry.md](./06-telemetry.md). Laya reports its own token counts, which telemetry can record at $0 under `provider = laya`.

### Phase 7 — Validation
- Unit tests for each candidate finder against the 8 documents.
- Run `cae eval` and compare with the Phase 0 baseline.
- Check what share of documents trigger Copilot. If it rises a lot, cost per document rises with it.
- Run the scanned document `07_telecom_norte_jcp_SCAN.pdf` end to end, so the OCR candidates are covered.

## 3. Trade-off (accepted)

Llama handled unusual wording for free. Without it, anything the regex candidates miss ends up at Copilot (paid) or human review. Phases 0 and 7 measure this, and the telemetry page ([06](./06-telemetry.md)) shows the cost effect.
