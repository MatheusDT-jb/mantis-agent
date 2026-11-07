# AI Worker (Python 3.12)

Agent pipeline + HTTP service used by the backend, the `mantis` command line, and developer tools.

```powershell
uv sync
uv tool install --editable .   # the global `mantis` command (scripts/start.* offer this); `mantis -help` lists the commands
uv run python -m app.devtools run [--no-copilot] [-i <files or folders>] [-o <out dir>] [--profile case|production]
uv run python -m app.devtools eval     # compare ../output with tests/eval/expected/expected.json
uv run python -m app.devtools check    # Ollama + Copilot connectivity
uv run python -m app.devtools schema   # export schemas/corporate_action_record.schema.json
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
| `agents/` | Copilot-only classifier/extractor (`copilot_pipeline.py`), investigator, run-scoped chat agent, review assistant, shared tools; `client.py` hands the same steps to an MCP client as delegated tasks |
| `ports/` | Provider-agnostic interfaces (Copilot locally, Bedrock on AWS) |
| `app/main.py` | FastAPI service (`/v1/runs`, cancel / resume / finalize, preview, chat, review assistant, revalidation, `/v1/kit` and `/v1/records/verify` for results executed by an MCP client) |
| `app/mantis_cli/` | The `mantis` command: `main.py` (arguments, help), `commands.py` (`-auth`, `-r`, `-runs`, `-tel`, `-logout`, `-set-url`, `-simple -auth/-r/-logout`), `app_client.py` (backend REST API with the OAuth bearer token), `mantis_oauth.py` (Mantis device flow, refresh rotation, revocation), `github_auth.py` (GitHub Device Flow for `-simple`), `device_flow.py` (RFC 8628 polling shared by both), `credentials.py` (OS credential store, file fallback), `config.py` (`~/.mantis`, app discovery) |
| `app/devtools.py` | Developer commands (`run`, `eval`, `check`, `schema`), formerly the `cae` CLI |

The `mantis` command keeps its files in `$MANTIS_HOME` (default `~/.mantis`): `app.json` (written by the Development backend so the command finds the app: the fixed MCP port's origin, `http://localhost:8765`), `config.json` (the address saved with `mantis -set-url`) and, only without a usable OS credential store or with `MANTIS_CREDENTIAL_STORE=file`, `credentials.json` (the Mantis OAuth tokens of `-auth`, one entry `mantis-oauth:<app address>` per app so a token is only sent to the app that issued it, and the GitHub token of `-simple -auth`). The app address comes from `-url`, then `$MANTIS_URL`, then `config.json`, then `app.json`, then `http://localhost:8088`; an address chosen by the user (the first three) is never silently replaced by another. Other variables: `MANTIS_URL` (app address), `MANTIS_GITHUB_CLIENT_ID` (OAuth App for `-simple -auth`).

Environment: `OLLAMA_HOST` (default `http://localhost:11434`), `CAE_LLM_MODEL` (`llama3.1:8b`), `CAE_LAYA` (`1`; `0` disables Laya), `CAE_LAYA_MODEL` (`multilingual`), `CAE_LAYA_MAX_LEN` (`2048`), `COPILOT_GITHUB_TOKEN` (fine-grained PAT with *Copilot Requests*), `CAE_COPILOT_MODEL` / `CAE_COPILOT_MODEL_PREFERENCE`, `CAE_INTERNAL_KEY`, `CAE_BACKEND_URL`.

Laya weights (~650 MB) download from Hugging Face on first use, into `~/.cache/huggingface`. The Docker image bakes them in. The worker preloads Laya in the background at startup, and `/health` reports its status.
