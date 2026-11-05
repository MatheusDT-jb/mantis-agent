# 08 — Pipeline modes and model selection

**Status: implemented.** Choose the mode and the model of every LLM step in **Run settings** (gear next to *Run agent*).

## 1. The two modes

### Hybrid (default): local models + Copilot

```mermaid
flowchart LR
  P["Parse / OCR<br/><i>pypdfium2 · RapidOCR</i><br/>local"] --> C["Classify<br/><b>Laya multilingual</b><br/>+ keyword guard<br/>local"]
  C --> E["Extract<br/><b>Ollama model</b> (default llama3.1:8b)<br/>token logprobs → confidence<br/>local"]
  E --> V["Validate<br/>rules + golden records"]
  V -->|uncertain only| I["Investigate<br/><b>Copilot model</b><br/>tools + verified quotes"]
  V --> R["Route<br/>policy thresholds"]
  I --> R
```

### Copilot only: no Laya / Ollama

```mermaid
flowchart LR
  P["Parse / OCR<br/><i>pypdfium2 · RapidOCR</i><br/>local OCR"] --> C["Classify<br/><b>Copilot model</b><br/>+ keyword guard"]
  C --> E["Extract<br/><b>Copilot model</b><br/>self-reported confidence ≤ 0.90<br/>scans: page images attached"]
  E --> V["Validate<br/>rules + golden records"]
  V -->|uncertain only| I["Investigate<br/><b>Copilot model</b>"]
  V --> R["Route<br/>policy thresholds"]
  I --> R
```

RapidOCR is kept for scans in both modes (a small local OCR model, not an LLM).

**Environment without local models.** `start.ps1 -Models Copilot` (Development only) makes the AppHost start the worker with `CAE_LOCAL_MODELS=0` and `CAE_LAYA=0`, and the backend with `Cae__ModelsProfile=Copilot`. The worker's `/health` no longer checks Ollama and Laya is never loaded. `/api/status` reports `models: "Copilot"`, the UI locks Run settings to Copilot only and shows *Copilot only* in the status bar, and a Hybrid run is rejected by the backend (400) and the worker (422). Production-style always runs its own Ollama container (`Local`).

## 2. Model per LLM step

| Step | Hybrid | Copilot only | Setting | Default |
|---|---|---|---|---|
| Classify | Laya `multilingual` (fixed) | Copilot model | `models.classify` | first available of `claude-sonnet-5.5 → gpt-6.1-sol → claude-sonnet-5 → gpt-6-sol` |
| Extract | Ollama model (pulled models only) | Copilot model | `models.local_extract` / `models.extract` | `CAE_LLM_MODEL` (`llama3.1:8b`) / Copilot preference |
| Investigate | Copilot model | Copilot model | `models.investigate` | Copilot preference |
| Chat | Copilot model | Copilot model | `models.chat` | Copilot preference |
| Review assistant | Copilot model | Copilot model | `models.review` | Copilot preference |

Lists come from the signed-in user's Copilot models (`/api/auth/me`) and the worker's local Ollama models (`/api/status` → `worker.ollama_models`). The mode and the chosen models are stored with each run (`Run.PipelineMode`, `Run.ModelsJson`, migration `AddPipelineMode`) and in every record (`run.pipeline_mode`, `run.models`, schema 1.2.0).

## 3. Confidence in Copilot-only mode

Copilot exposes no token probabilities, so:

- **Classification:** the model's self-reported confidence, capped at 0.90 unless the deterministic legal/tax keyword markers agree. Any disagreement multiplies it by 0.7, so the document is investigated (same guard as hybrid mode). Stored as `classification.classifier = "copilot:<model>"`, `llm_label`, `llm_probability`.
- **Extraction:** each value comes with a self-reported confidence, capped at **0.90** (`confidence.llm`). Values must still be found verbatim in the document (grounding; ungrounded values are rejected), and deterministic rules can add the corroboration bonus (+0.05, e.g. gross × (1 − IRRF) = net) or cap it further.

## 4. Results on the 8 sample notices (`cae run --mode copilot`, `claude-sonnet-5.5`)

| Metric | Hybrid (+ Copilot double-check) | Copilot only |
|---|---|---|
| Field accuracy | 100% | 100% |
| Classification | 8/8 | 8/8 |
| Routing | 8/8 | 8/8 |
| Values without evidence | 0 | 0 |
| Copilot calls | investigations only (docs 02, 03, 04, 05, 06, 07, 08) | 2 per document + investigations (03, 04, 05, 07, 08) |
| AI credits (this batch) | investigations only | ≈ 25.5 (≈ 3.2 per document) |

Docs 02 and 06 are auto-approved in Copilot-only mode: Copilot is confident about the type, where Laya was not (0.47 / 0.51), so no investigation is needed. Doc 03 (title "Dividendos", body JCP) and doc 07 (scan) are still investigated and approved with notes; 04, 05, 08 go to human review for the same reasons as in hybrid mode.

## 5. Where it lives

| Layer | Files |
|---|---|
| Worker | `agents/copilot_pipeline.py` (Copilot classifier/extractor), `agents/factory.py` (wiring), `core/classify.py` (`classify_with_model`, shared keyword guard), `core/pipeline.py` (`RunConfig.mode`, `cloud`), `app/main.py` (`pipeline_mode`, `models`, `/health` → `ollama_models`), `app/devtools.py` (formerly `app/cli.py`: `--mode`, `--classify-model`, `--extract-model`, `--copilot-model`) |
| Backend | `Run.PipelineMode` / `ModelsJson` + migrations, `POST /api/runs` (`pipelineMode`, `models`; Copilot-only requires sign-in), chat / review assist `model` |
| Frontend | `SettingsModal.tsx` (mode cards, pipeline diagram with model pickers, assistant models), `store.ts` (`pipelineMode`, `models`) |
