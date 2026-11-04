# AI Worker (Python 3.12)

Agent pipeline + HTTP service used by the backend, and the `cae` CLI.

```powershell
uv sync
uv run cae run [--no-copilot] [-i <files or folders>] [-o <out dir>] [--profile case|production]
uv run cae eval          # compare ../output with tests/eval/expected/expected.json
uv run cae check         # Ollama + Copilot connectivity
uv run cae schema        # export schemas/corporate_action_record.schema.json
uv run pytest            # unit tests
uv run python tests/eval/calibrate_laya.py   # refit Laya's temperature (writes config/laya_calibration.json)
uv run uvicorn app.main:app --port 8000   # HTTP API (normally started by Aspire)
```

| Path | Purpose |
|---|---|
| `core/parsing/` | Format registry (magic bytes) → `ParsedDocument` (lines, char boxes, OCR confidence) |
| `core/llm/ollama_client.py` | JSON-schema generation + token logprobs mapped onto each JSON value |
| `core/llm/laya_client.py` | Laya decision model (multilingual checkpoint, lazy load, temperature calibration, graceful fallback) |
| `core/classify.py`, `core/extract.py` | Classification (Laya decides, keyword legal/tax markers cross-check) and Llama extraction (verbatim values), focused re-ask of uncertain fields |
| `core/grounding.py` | Evidence for every value (exact → normalized → typed → fuzzy) |
| `core/rules/engine.py` | Deterministic rules `GR/ID/DT/AM/RT/CY/CL-*` |
| `core/confidence.py`, `core/routing.py` | Confidence fusion and routing decisions (thresholds in `config/policy.yaml`) |
| `core/pipeline.py`, `core/runner.py` | LangGraph per-document graph and batch runner |
| `core/report.py`, `core/revalidate.py` | Output writers; revalidation after human corrections |
| `core/usage.py` | Telemetry: `UsageCollector` (Copilot `assistant.usage` events → tokens, premium requests, AI credits) and context-bound recording of local Ollama/Laya calls at $0; emitted as `usage` events, summarized in `audit.llm_usage` |
| `agents/` | Copilot investigator, run-scoped chat agent, shared tools |
| `ports/` | Provider-agnostic interfaces (Copilot locally, Bedrock on AWS) |
| `app/main.py`, `app/cli.py` | FastAPI service and CLI |

Environment: `OLLAMA_HOST` (default `http://localhost:11434`), `CAE_LLM_MODEL` (`llama3.1:8b`), `CAE_LAYA` (`1`; `0` disables Laya), `CAE_LAYA_MODEL` (`multilingual`), `CAE_LAYA_MAX_LEN` (`2048`), `COPILOT_GITHUB_TOKEN` (fine-grained PAT with *Copilot Requests*), `CAE_COPILOT_MODEL` / `CAE_COPILOT_MODEL_PREFERENCE`, `CAE_INTERNAL_KEY`, `CAE_BACKEND_URL`.

Laya weights (~650 MB) download from Hugging Face on first use, into `~/.cache/huggingface`. The Docker image bakes them in. The worker preloads Laya in the background at startup, and `/health` reports its status.
