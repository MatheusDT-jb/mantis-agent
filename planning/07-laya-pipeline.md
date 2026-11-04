# 07 — Laya as the classifier

**Status: implemented** (branch `feature/laya-pipeline`).

`parse (text layer / RapidOCR) → classify (Laya + keyword guard) → extract (Llama via Ollama) → validate (rules + golden record) → investigate (Copilot, when uncertain) → route`

## 1. What changed

| Job | Before | Now |
|---|---|---|
| Reading text | PDF text layer; **RapidOCR** for scans | No change. RapidOCR turns page images into text; it does not extract fields |
| Classification | Llama proposed; keywords could override; Laya only adjusted the confidence | **Laya decides**; keyword legal/tax markers are a deterministic cross-check |
| Field extraction | Llama (Ollama) | **No change**: Llama (Ollama) |
| Investigation | Copilot on uncertainty | No change (prompt now describes Laya as the classifier) |

### Classification rules ([classify.py](../ai-worker/core/classify.py) `decide_label`)
- Laya's top label and its temperature-calibrated probability are the label and the confidence.
- Keywords agree or have no opinion → Laya's probability is the confidence.
- Keywords disagree → confidence × 0.7 (always below 0.90 → Copilot / human review).
- Laya not confident (< 0.90) **and** strong body markers (score ≥ 4: legal basis, tax) indicate another type → the markers set the label, with confidence `max(p_laya(markers), 1 − p_laya(top)) × 0.7`. Tax treatment depends on the legal basis, so deterministic evidence beats an unsure model.
- Laya unavailable → markers decide with confidence capped at 0.6 (strong) / 0.4 (weak); no markers → `OUTRO` at 0.0. Every case is investigated.
- Title-declared type and multi-event detection are now keyword/regex only.

### Output schema 1.1.0
- Removed `classification.llm_label` / `llm_probability` (classification no longer uses an LLM). Older stored records that still carry them load fine (unknown fields are ignored).
- `run.models`: `classifier` (Laya checkpoint), `extractor` (Ollama model), `investigator`.

## 2. Why Laya does not extract fields

The original plan was to have regex find candidate values and Laya pick the right one. Laya only supports `choice`, `score` and `noul` (yes/no) questions, so three framings were probed on the 8 labeled documents (dates only):

| Framing | Correct |
|---|---|
| One `choice` question per field, options = every date in the document (+ `NOT_STATED`) | Same answer for every field in a document; unusable |
| One yes/no question per field, per date, on a local context window | 13 / 28 (46%) |
| Role of each date (`choice`: data com / ex / payment / approval / notice / credit / other), ~50 chars of context | 19 / 30 (63%) |

Llama scores 100% on the same fields. **Decision:** Laya classifies, Llama keeps extraction. Removing Ollama would need another extractor (deterministic label rules or a small key-value model such as GLiNER / LayoutLM); that is a possible later experiment.

## 3. Results (`cae run --no-copilot` + `cae eval`, 8 documents)

| Metric | Llama classifier (before) | Laya classifier (now) |
|---|---|---|
| Field accuracy | 100% | 100% |
| Classification accuracy | 8/8 | 8/8 |
| Routing accuracy | 8/8 | 8/8 |
| Extracted fields / without evidence | 106 / 0 | 106 / 0 |
| Classify time per document | ~4.5 s (Llama) | ~0.5 s (Laya, after a one-off ~7 s model load) |

Per document the routing decisions are identical. Classification confidence changed where the voters disagree: doc 02 0.67 → 0.47, doc 03 0.16 → 0.36 (Laya leaned DIVIDENDO at 0.48; JCP markers set the label), doc 06 0.71 → 0.51, doc 07 0.42 → 0.57. All stay below 0.90, so they are still investigated.

With Copilot enabled (`cae run`, investigator `claude-sonnet-5.5`) the committed [`output/`](../output) was regenerated: same accuracy, and every decision and priority is identical to the previous output (02, 03, 06, 07 `APPROVED_WITH_NOTES` after Copilot confirmed the type; 04, 05, 08 `HUMAN_REVIEW`; 01 `AUTO_APPROVED`).

## 4. Follow-ups
- Telemetry ([06](./06-telemetry.md)) can record Laya calls (`provider = laya`, $0) next to Llama and Copilot.
- Removing Ollama entirely needs another field extractor (deterministic label rules, or a small key-value model such as GLiNER / LayoutLM).
