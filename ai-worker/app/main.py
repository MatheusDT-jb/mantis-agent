"""AI worker HTTP API (called by the .NET backend only).

POST /v1/runs                 start a batch (documents fetched from the backend, events/artifacts posted back)
POST /v1/records/verify       MCP local execution: verify an MCP client's own results (deterministic, synchronous)
POST /v1/runs/{id}/cancel     cancel a running batch
POST /v1/records/revalidate   apply human corrections and re-run rules/routing (no LLM)
POST /v1/chat                 run-scoped Copilot chat (Server-Sent Events)
POST /v1/reviews/assist       review assistant: analyst instruction → proposal (approve / reject / correct)
POST /v1/auth/copilot-check   validate a GitHub token for Copilot and list models
POST /v1/preview              extracted text of a document (UI preview of formats the browser can't render)
POST /v1/runs/{id}/resume     MCP delegation: continue a paused document with the client's answer (planning/11 §3)
POST /v1/runs/{id}/finalize   MCP delegation: write the run outputs once every document is finished
POST /v1/tools/{name}         MCP delegation: investigation tools over a paused document's snapshot
POST /v1/pages                MCP delegation: render one page of a document as PNG (get-page-image)
POST /v1/kit                  MCP local execution: instructions, prompts, schemas and policy (get-local-execution-kit)
GET  /health                  liveness + dependencies
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import secrets
import shutil
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from core.golden import parse_golden_csv
from core.llm import laya_client
from core.llm.ollama_client import DEFAULT_MODEL, OLLAMA_HOST, health, list_models
from core.pipeline import PendingDocument, RunConfig
from core.policy import load_policy
from core.revalidate import CorrectionError, revalidate
from core.runner import finalize_run, run_batch

log = logging.getLogger("cae.worker")
logging.basicConfig(level=logging.INFO)
logging.getLogger("RapidOCR").setLevel(logging.WARNING)

INTERNAL_KEY = os.environ.get("CAE_INTERNAL_KEY") or ""
if not INTERNAL_KEY:
    # No shared key (F7): accept nothing rather than a well-known default. The AppHost always sets CAE_INTERNAL_KEY.
    INTERNAL_KEY = secrets.token_hex(32)
    log.warning("CAE_INTERNAL_KEY is not set: the worker generated a random key, so the backend can't call it")
MAX_DOCUMENT_BYTES = int(os.environ.get("CAE_MAX_DOCUMENT_BYTES", str(20 * 1024 * 1024)))
RUN_LOCK = asyncio.Semaphore(int(os.environ.get("CAE_MAX_CONCURRENT_RUNS", "1")))
CANCELLED: set[str] = set()
ACTIVE: dict[str, str] = {}
# start.ps1 -Models Copilot → the AppHost sets CAE_LOCAL_MODELS=0: no Ollama / Laya on this machine, Copilot-only runs.
LOCAL_MODELS = os.environ.get("CAE_LOCAL_MODELS", "1").lower() not in ("0", "false", "no", "off")
NO_LOCAL_MODELS_MSG = ("This environment runs without local models (started with -Models Copilot): "
                       "choose the Copilot-only pipeline in Run settings")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if LOCAL_MODELS:
        log.info("AI worker starting (Ollama %s, model %s, Laya %s)", OLLAMA_HOST, DEFAULT_MODEL,
                 laya_client.LAYA_MODEL if laya_client.ENABLED else "disabled")
    else:
        log.info("AI worker starting without local models (Copilot-only profile)")
    preload = asyncio.create_task(asyncio.to_thread(laya_client.preload))  # no-op when Laya is disabled
    yield
    preload.cancel()


app = FastAPI(title="Mantis AI Worker", version="1.0.0", lifespan=lifespan)


def _auth(key: str | None) -> None:
    if key is None or not secrets.compare_digest(key, INTERNAL_KEY):
        raise HTTPException(status_code=401, detail="invalid internal key")


class DocumentRef(BaseModel):
    id: str
    file_name: str
    url: str = Field(description="Backend URL to download the content (internal key required)")


class RunRequest(BaseModel):
    run_id: str
    documents: list[DocumentRef]
    golden_csv: str
    golden_name: str = "golden_records.csv"
    policy_profile: str = "case"
    callback_url: str = Field(description="Backend base URL for /internal/executions/{run_id}/... (run_id = the execution id)")
    model: str | None = None
    copilot_model: str | None = None
    use_copilot: bool = True
    # client: classification and extraction are delegated to the MCP client (planning/11 M4)
    pipeline_mode: Literal["hybrid", "copilot", "client"] = "hybrid"
    # per-step models: classify / extract / investigate (Copilot model ids) and local_extract (Ollama model)
    models: dict[str, str | None] = Field(default_factory=dict)
    # Who double-checks uncertain documents: copilot (default, `use_copilot`), the MCP client, or nobody.
    investigator: Literal["copilot", "client", "none"] | None = None
    client_model: str | None = Field(default=None, description="Model the MCP client said it uses (audit only)")


class _Wiring:
    def __init__(self, investigator, cloud, owner):
        self.investigator, self.cloud, self.owner = investigator, cloud, owner

    async def close(self) -> None:
        if self.owner is not None:
            await self.owner.close()


def _wire(mode: str, use_copilot: bool, investigator: str | None, models: dict[str, str | None], copilot_model: str | None,
          client_model: str | None, token: str | None) -> _Wiring:
    """Investigator + cloud models for a run (or a resumed MCP document)."""
    from agents.client import ClientInvestigator, ClientPipelineModels
    from agents.factory import build_copilot
    from ports.investigator import NullInvestigator

    copilot_investigates = use_copilot if investigator is None else investigator == "copilot"
    w = build_copilot("hybrid" if mode == "client" else mode, copilot_investigates, token,
                      classify_model=models.get("classify"), extract_model=models.get("extract"),
                      investigate_model=models.get("investigate") or copilot_model)
    inv = w.investigator
    if investigator == "client":
        inv = ClientInvestigator(model=client_model)
    elif investigator == "none":
        inv = NullInvestigator("Investigation disabled for this run")
    cloud = ClientPipelineModels(model=client_model) if mode == "client" else w.cloud
    return _Wiring(inv, cloud, w.client_owner)


class RevalidateRequest(BaseModel):
    record: dict[str, Any]
    corrections: list[dict[str, Any]]
    golden_csv: str
    policy_profile: str = "case"


class ChatRequest(BaseModel):
    question: str
    history: list[dict[str, str]] = Field(default_factory=list)
    records: list[dict[str, Any]] = Field(default_factory=list)
    exceptions_md: str = ""
    copilot_model: str | None = None


@app.get("/health")
async def get_health():
    from agents.copilot_investigator import MODEL_PREFERENCE

    if not LOCAL_MODELS:
        return {"status": "ok", "local_models": False, "ollama": "not used (Copilot-only models)", "model": None,
                "laya": laya_client.status(), "ollama_models": [], "copilot_preference": MODEL_PREFERENCE,
                "active_runs": list(ACTIVE)}
    ok, msg = await asyncio.to_thread(health, DEFAULT_MODEL)
    return {"status": "ok" if ok else "degraded", "local_models": True, "ollama": msg, "model": DEFAULT_MODEL,
            "laya": laya_client.status(), "ollama_models": await asyncio.to_thread(list_models),
            "copilot_preference": MODEL_PREFERENCE, "active_runs": list(ACTIVE)}


@app.get("/alive")
async def alive():
    return {"status": "ok"}


@app.post("/v1/auth/copilot-check")
async def copilot_check(x_internal_key: str | None = Header(None), x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(400, "X-GitHub-Token required")
    from agents.copilot_investigator import CopilotInvestigator

    inv = CopilotInvestigator(github_token=x_github_token)
    try:
        ok, who, models = await inv.check()
    finally:
        await inv.close()
    return {"ok": ok, "detail": who, "models": models}


@app.post("/v1/runs", status_code=202)
async def start_run(req: RunRequest, background: BackgroundTasks, x_internal_key: str | None = Header(None),
                    x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    if not LOCAL_MODELS and req.pipeline_mode == "hybrid":
        raise HTTPException(422, NO_LOCAL_MODELS_MSG)
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
    if golden.errors:
        raise HTTPException(422, {"golden_errors": golden.errors})
    background.add_task(_execute_run, req, x_github_token)
    return {"run_id": req.run_id, "status": "queued"}


@app.post("/v1/runs/{run_id}/cancel")
async def cancel_run(run_id: str, x_internal_key: str | None = Header(None)):
    _auth(x_internal_key)
    CANCELLED.add(run_id)
    return {"run_id": run_id, "status": "cancelling"}


async def _execute_run(req: RunRequest, token: str | None) -> None:
    headers = {"X-Internal-Key": INTERNAL_KEY}
    base = (os.environ.get("CAE_BACKEND_URL") or req.callback_url).rstrip("/")
    async with httpx.AsyncClient(timeout=60) as http:
        queue: asyncio.Queue = asyncio.Queue()
        counter = {"n": 0}

        async def post_events(batch: list[dict]) -> None:
            for attempt in range(3):
                try:
                    r = await http.post(f"{base}/internal/executions/{req.run_id}/events", json={"events": batch}, headers=headers)
                    r.raise_for_status()
                    return
                except Exception as e:  # noqa: BLE001
                    log.warning("event callback failed (%s), retry %d", e, attempt)
                    await asyncio.sleep(1 + attempt)

        async def pump() -> None:
            # single consumer → events reach the backend in order (batched when they pile up)
            while True:
                item = await queue.get()
                if item is None:
                    return
                batch = [item]
                while not queue.empty() and len(batch) < 50:
                    nxt = queue.get_nowait()
                    if nxt is None:
                        await post_events(batch)
                        return
                    batch.append(nxt)
                await post_events(batch)

        def emit(e: dict) -> None:
            counter["n"] += 1
            queue.put_nowait({**e, "event_id": f"{req.run_id}-{counter['n']}"})

        pump_task = asyncio.create_task(pump())

        async with RUN_LOCK:
            ACTIVE[req.run_id] = "running"
            work = Path(tempfile.mkdtemp(prefix=f"cae_in_{req.run_id}_"))
            try:
                files = []
                for d in req.documents:
                    url = d.url if d.url.startswith("http") else f"{base}{d.url}"
                    r = await http.get(url, headers=headers)
                    r.raise_for_status()
                    p = work / Path(d.file_name).name
                    p.write_bytes(r.content)
                    files.append(p)
                golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
                wiring = _wire(req.pipeline_mode, req.use_copilot, req.investigator, req.models, req.copilot_model,
                               req.client_model, token)
                cfg = RunConfig(run_id=req.run_id, policy=load_policy(req.policy_profile), golden=golden,
                                model=req.models.get("local_extract") or req.model or DEFAULT_MODEL,
                                investigator=wiring.investigator, emit=emit, cancelled=lambda: req.run_id in CANCELLED,
                                mode=req.pipeline_mode, cloud=wiring.cloud)
                out_dir = work / "output"
                try:
                    result = await run_batch(files, out_dir, cfg)
                finally:
                    await wiring.close()
                queue.put_nowait(None)
                await pump_task
                for rec in result.records:
                    await http.post(f"{base}/internal/executions/{req.run_id}/records", headers=headers,
                                    json=rec.model_dump(mode="json"))
                if result.pending and not cfg.cancelled():
                    # Paused documents: the backend stores the packets + snapshots and hands them to the MCP client.
                    r = await http.post(f"{base}/internal/executions/{req.run_id}/delegations", headers=headers, json={
                        "inputs": result.inputs, "meta": result.meta, "golden_summary": golden.summary,
                        "tasks": [_delegation(d, cfg) for d in result.pending]})
                    r.raise_for_status()
                    return
                for p in result.outputs:
                    await http.post(f"{base}/internal/executions/{req.run_id}/artifacts", headers=headers,
                                    files={"file": (p.name, p.read_bytes(), "application/octet-stream")})
                await post_events([{"type": "run", "run_id": req.run_id, "status": "artifacts_ready",
                                    "event_id": f"{req.run_id}-artifacts"}])
            except Exception as e:  # noqa: BLE001
                log.exception("run %s failed", req.run_id)
                if not pump_task.done():
                    queue.put_nowait(None)
                    await pump_task
                await post_events([{"type": "run", "run_id": req.run_id, "status": "failed", "message": str(e),
                                    "event_id": f"{req.run_id}-failed"}])
            finally:
                ACTIVE.pop(req.run_id, None)
                CANCELLED.discard(req.run_id)
                # Downloaded documents and output JSONs are plaintext copies: never leave them in the temp folder (F6).
                shutil.rmtree(work, ignore_errors=True)


def _delegation(d: PendingDocument, cfg: RunConfig) -> dict[str, Any]:
    from core.snapshot import dump_state

    return {"record_id": d.record_id, "document": d.document, "kind": d.kind, "stage": d.stage, "packet": d.packet,
            "snapshot": {**dump_state(d.state), "run_models": cfg.models()}}


class ResumeRequest(BaseModel):
    record_id: str
    kind: Literal["classify", "extract", "investigate"]
    stage: Literal["classify", "extract", "investigate"]
    snapshot: dict[str, Any]
    answer: dict[str, Any] | None = Field(default=None, description="The client's result; null = skipped / expired")
    skipped_reason: str | None = None
    usage: dict[str, Any] | None = None
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    golden_csv: str
    golden_name: str = "golden_records.csv"
    policy_profile: str = "case"
    pipeline_mode: Literal["hybrid", "copilot", "client"] = "hybrid"
    investigator: Literal["copilot", "client", "none"] | None = "client"
    models: dict[str, str | None] = Field(default_factory=dict)
    copilot_model: str | None = None
    client_model: str | None = None


@app.post("/v1/runs/{run_id}/resume")
async def resume_document(run_id: str, req: ResumeRequest, x_internal_key: str | None = Header(None),
                          x_github_token: str | None = Header(None)):
    """Continue one paused document with the MCP client's answer. Returns the finished record, or the next delegated
    step (e.g. extraction after a delegated classification), plus the step events for the dashboard."""
    _auth(x_internal_key)
    from agents.client import ClientAnswer
    from core.pipeline import DocumentPipeline
    from core.snapshot import load_state

    try:
        state = load_state(req.snapshot)
    except (KeyError, ValueError, TypeError) as e:
        raise HTTPException(422, f"invalid snapshot: {e}") from e
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
    events: list[dict[str, Any]] = []
    wiring = _wire(req.pipeline_mode, True, req.investigator, req.models, req.copilot_model, req.client_model,
                   x_github_token)
    answer = ClientAnswer(req.kind, req.answer, model=req.client_model, usage=req.usage, tool_calls=req.tool_calls,
                          reason=req.skipped_reason)
    if req.kind == "investigate":
        wiring.investigator.answer = answer  # type: ignore[attr-defined]
    elif wiring.cloud is not None and hasattr(wiring.cloud, "answer"):
        wiring.cloud.answer = answer
    else:
        raise HTTPException(422, f"run mode {req.pipeline_mode!r} does not delegate {req.kind}")
    work = Path(tempfile.mkdtemp(prefix=f"cae_res_{run_id}_"))
    cfg = RunConfig(run_id=run_id, policy=load_policy(req.policy_profile), golden=golden,
                    model=req.models.get("local_extract") or DEFAULT_MODEL, investigator=wiring.investigator,
                    work_dir=work, emit=events.append, mode=req.pipeline_mode, cloud=wiring.cloud,
                    models_info=req.snapshot.get("run_models"))
    try:
        out = await DocumentPipeline(cfg).resume(state, req.stage)
    finally:
        await wiring.close()
        shutil.rmtree(work, ignore_errors=True)
    if isinstance(out, PendingDocument):
        return {"status": "pending", "delegation": _delegation(out, cfg), "events": events}
    return {"status": "done", "record": out.model_dump(mode="json"), "events": events}


class FinalizeRequest(BaseModel):
    records: list[dict[str, Any]]
    golden_summary: dict[str, Any] = Field(default_factory=dict)
    inputs: list[dict[str, Any]] = Field(default_factory=list)
    meta: dict[str, Any] = Field(default_factory=dict)


@app.post("/v1/runs/{run_id}/finalize")
async def finalize(run_id: str, req: FinalizeRequest, x_internal_key: str | None = Header(None)):
    """Every document of a delegated run is finished: write the same outputs a normal run writes."""
    _auth(x_internal_key)
    from core.models import CorporateActionRecord

    recs = [CorporateActionRecord.model_validate(r) for r in req.records]
    out = Path(tempfile.mkdtemp(prefix=f"cae_fin_{run_id}_"))
    try:
        files = finalize_run(recs, out, run_id, req.golden_summary, req.inputs, req.meta)
        # Bytes as written (CRLF on Windows): the content must hash exactly as listed in run_manifest.json.
        return {"files": [{"name": f.name, "content": f.read_bytes().decode("utf-8")} for f in files],
                "summary": {d: sum(1 for r in recs if r.routing.decision == d)
                            for d in ("AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW", "REJECTED")}}
    finally:
        shutil.rmtree(out, ignore_errors=True)


class ToolRequest(BaseModel):
    snapshot: dict[str, Any]
    golden_csv: str = ""
    golden_name: str = "golden_records.csv"
    policy_profile: str = "case"
    args: dict[str, Any] = Field(default_factory=dict)


@app.post("/v1/tools/{name}")
async def run_tool(name: str, req: ToolRequest, x_internal_key: str | None = Header(None)):
    """The investigation tools Copilot gets (agents/tools.py), over a paused document's snapshot. Read-only."""
    _auth(x_internal_key)
    from agents.tools import build_tool_functions
    from core.models import Classification, GoldenValidation, ToolCall
    from core.snapshot import load_state
    from ports.investigator import InvestigationContext

    try:
        st = load_state(req.snapshot)
    except (KeyError, ValueError, TypeError) as e:
        raise HTTPException(422, f"invalid snapshot: {e}") from e
    if "doc" not in st:
        raise HTTPException(422, "the document has no parsed text")
    cls = st.get("classification") or Classification(event_type="OUTRO")
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
    ctx = InvestigationContext(doc=st["doc"], event_type=cls.event_type, classification=cls,
                               fields=st.get("fields") or {}, rules=st.get("rules") or [],
                               golden_validation=st.get("golden_validation") or GoldenValidation(status="NOT_FOUND"),
                               golden=golden, policy=load_policy(req.policy_profile), triggers=st.get("triggers") or [])
    log: list[ToolCall] = []
    tools = build_tool_functions(ctx, log)
    key = name.replace("-", "_")
    if key not in tools:
        raise HTTPException(404, f"unknown tool {name!r}")
    _, ptype, fn = tools[key]
    if key in ("check_dates", "check_amounts") and not ctx.fields:
        raise HTTPException(422, f"{name} needs the extracted fields (available in investigate tasks)")
    try:
        params = ptype.model_validate(req.args)
    except ValueError as e:
        raise HTTPException(422, f"invalid arguments: {e}") from e
    try:
        out = await asyncio.to_thread(fn, params)
    except (ValueError, KeyError, ArithmeticError) as e:
        raise HTTPException(422, f"{name}: {type(e).__name__}: {e}") from e
    return {"result": json.loads(out), "tool_call": log[-1].model_dump(mode="json") if log else None}


class PageRequest(BaseModel):
    file_name: str
    content_b64: str
    document: str | None = Field(default=None, description="Member name inside a container (zip / e-mail)")
    page: int = 1
    dpi: int = 150


@app.post("/v1/pages")
async def render_page(req: PageRequest, x_internal_key: str | None = Header(None)):
    """One page of a document as PNG (MCP `get-page-image`): PDFs are rendered, images are returned as PNG."""
    _auth(x_internal_key)
    from core.parsing.registry import expand

    if len(req.content_b64) // 4 * 3 > MAX_DOCUMENT_BYTES + 3:
        raise HTTPException(413, f"Document is larger than the {MAX_DOCUMENT_BYTES // (1024 * 1024)} MB limit")
    try:
        raw = base64.b64decode(req.content_b64, validate=True)
    except ValueError as e:
        raise HTTPException(400, "content_b64 is not valid base64") from e
    dpi = max(50, min(req.dpi, 200))

    def work() -> tuple[bytes, int]:
        import io

        from PIL import Image

        tmp = Path(tempfile.mkdtemp(prefix="cae_page_"))
        try:
            src = tmp / (Path(req.file_name).name or "document")
            src.write_bytes(raw)
            parts = expand(src, tmp)
            target = next((f for f in parts if req.document and f.name == Path(req.document).name), parts[0] if parts else src)
            buf = io.BytesIO()
            if target.suffix.lower() == ".pdf":
                import pypdfium2 as pdfium

                pdf = pdfium.PdfDocument(str(target))
                try:
                    n = len(pdf)
                    if not 1 <= req.page <= n:
                        raise HTTPException(422, f"page must be between 1 and {n}")
                    pdf[req.page - 1].render(scale=dpi / 72).to_pil().save(buf, format="PNG", optimize=True)
                finally:
                    pdf.close()
                return buf.getvalue(), n
            try:
                img = Image.open(target)
            except Exception as e:
                raise HTTPException(422, "this format has no page images: read it with get-page-text") from e
            n = getattr(img, "n_frames", 1)
            if not 1 <= req.page <= n:
                raise HTTPException(422, f"page must be between 1 and {n}")
            img.seek(req.page - 1)
            img = img.convert("RGB")
            img.thumbnail((2000, 2000))
            img.save(buf, format="PNG", optimize=True)
            return buf.getvalue(), n
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    png, pages = await asyncio.to_thread(work)
    return {"mime_type": "image/png", "data_b64": base64.b64encode(png).decode(), "page": req.page, "pages": pages}


class ReportsRequest(BaseModel):
    run_id: str
    records: list[dict[str, Any]]
    golden_summary: dict[str, Any] = Field(default_factory=dict)


class PreviewRequest(BaseModel):
    file_name: str
    content_b64: str


@app.post("/v1/preview")
async def preview(req: PreviewRequest, x_internal_key: str | None = Header(None)):
    """Text the agent reads from a document (OCR included), for formats the browser can't display natively.
    Containers (zip, e-mail attachments) return one part per file."""
    _auth(x_internal_key)
    from core.parsing.registry import UnsupportedDocument, expand, parse_file

    if len(req.content_b64) // 4 * 3 > MAX_DOCUMENT_BYTES + 3:  # checked before decoding
        raise HTTPException(413, f"Document is larger than the {MAX_DOCUMENT_BYTES // (1024 * 1024)} MB limit")
    try:
        raw = base64.b64decode(req.content_b64, validate=True)
    except ValueError as e:
        raise HTTPException(400, "content_b64 is not valid base64") from e

    def work() -> list[dict[str, Any]]:
        tmp = Path(tempfile.mkdtemp(prefix="cae_prev_"))
        try:
            src = tmp / (Path(req.file_name).name or "document")
            src.write_bytes(raw)
            parts: list[dict[str, Any]] = []
            for f in expand(src, tmp):
                try:
                    d = parse_file(f, tmp)
                except UnsupportedDocument as e:
                    parts.append({"file_name": f.name, "error": f"{e.reason}: {e}"})
                    continue
                parts.append({"file_name": f.name, "parser": d.parser, "source_kind": d.source_kind, "pages": d.pages,
                              "ocr_mean": d.ocr_mean, "text": d.full_text, "warnings": d.warnings,
                              "page_texts": [{"page": p, "text": "\n".join(ln.text for ln in d.lines if ln.page == p)}
                                             for p in range(1, max(d.pages, 1) + 1)]})
            return parts
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    try:
        parts = await asyncio.to_thread(work)
    except UnsupportedDocument as e:
        raise HTTPException(422, f"{e.reason}: {e}") from e
    return {"parts": parts}


class KitRequest(BaseModel):
    policy_profile: str = "case"


@app.post("/v1/kit")
async def local_kit(req: KitRequest, x_internal_key: str | None = Header(None)):
    """MCP get-local-execution-kit: the instructions, prompts, schemas, fields and policy of the pipeline (planning/13 §8.3)."""
    _auth(x_internal_key)
    from agents.local import kit

    try:
        return kit(req.policy_profile)
    except KeyError as e:
        raise HTTPException(422, f"unknown policy profile {req.policy_profile!r}") from e


class LocalResult(BaseModel):
    """What an MCP client's own model produced for one document (the kit's two steps)."""
    classification: dict[str, Any]
    extraction: dict[str, Any]
    model: str | None = None
    usage: dict[str, Any] | None = None
    proposed_decision: str | None = Field(default=None, description="The decision the client expects (compared, never applied)")


class VerifyRequest(BaseModel):
    run_id: str = Field(description="The execution the verified records are stored in")
    documents: list[DocumentRef]
    results: dict[str, LocalResult] = Field(description="By document file name (a file inside a ZIP / e-mail: its own name)")
    golden_csv: str
    golden_name: str = "golden_records.csv"
    policy_profile: str = "case"
    callback_url: str = Field(description="Backend base URL to download the documents")
    client_model: str | None = None


@app.post("/v1/records/verify")
async def verify_records(req: VerifyRequest, x_internal_key: str | None = Header(None)):
    """MCP local execution (planning/13 §8.3): verifies the results an MCP client produced with its own model.

    Deterministic, no model call: the documents are parsed again from the stored files and the normal pipeline runs with
    the client's classification and extraction in place of the model calls (grounding, normalization, golden records,
    rules, confidence caps, routing). Returns the verified records, the step events, the output files and, per document,
    what was confirmed or changed and why. Documents without a result are not executed."""
    _auth(x_internal_key)
    from agents.local import LocalResultModels, verification_report
    from ports.investigator import NullInvestigator

    if not req.results:
        raise HTTPException(422, "results is empty")
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"), source=req.golden_name)
    if golden.errors:
        raise HTTPException(422, {"golden_errors": golden.errors})
    events: list[dict[str, Any]] = []

    def emit(e: dict) -> None:
        events.append({**e, "event_id": f"{req.run_id}-v{len(events) + 1}"})

    headers = {"X-Internal-Key": INTERNAL_KEY}
    base = (os.environ.get("CAE_BACKEND_URL") or req.callback_url).rstrip("/")
    work = Path(tempfile.mkdtemp(prefix=f"cae_verify_{req.run_id}_"))
    try:
        files = []
        async with httpx.AsyncClient(timeout=60) as http:
            for d in req.documents:
                url = d.url if d.url.startswith("http") else f"{base}{d.url}"
                r = await http.get(url, headers=headers)
                if r.status_code != 200:
                    raise HTTPException(502, f"could not download {d.file_name} (HTTP {r.status_code})")
                p = work / Path(d.file_name).name
                p.write_bytes(r.content)
                files.append(p)
        proposals = {name: res.model_dump() for name, res in req.results.items()}
        cfg = RunConfig(run_id=req.run_id, policy=load_policy(req.policy_profile), golden=golden,
                        investigator=NullInvestigator("Local execution: the MCP client's results are verified by the rules, "
                                                      "not investigated"),
                        emit=emit, mode="client", cloud=LocalResultModels(proposals, req.client_model))
        result = await run_batch(files, work / "output", cfg)
        records = [r.model_dump(mode="json") for r in result.records]
        verification = [verification_report(r, proposals.get(r.document.file_name, {})) for r in result.records]
        processed = {r.document.file_name for r in result.records}
        return {
            "records": records, "events": events,
            # bytes as written: the content must hash exactly as listed in run_manifest.json
            "files": [{"name": f.name, "content": f.read_bytes().decode("utf-8")} for f in result.outputs],
            "summary": {d: sum(1 for r in result.records if r.routing.decision == d)
                        for d in ("AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW", "REJECTED")},
            "verification": verification,
            "unused_results": sorted(set(req.results) - processed),
        }
    finally:
        # downloaded documents and output JSONs are plaintext copies: never leave them in the temp folder (F6)
        shutil.rmtree(work, ignore_errors=True)


@app.post("/v1/reports")
async def reports(req: ReportsRequest, x_internal_key: str | None = Header(None)):
    """Regenerate the exceptions report (MD + CSV) from the current records (after human review)."""
    _auth(x_internal_key)
    from core.models import CorporateActionRecord
    from core.report import write_exceptions

    recs = [CorporateActionRecord.model_validate(r) for r in req.records]
    out = Path(tempfile.mkdtemp(prefix="cae_rep_"))
    try:
        md, csv_path = write_exceptions(recs, out, req.run_id, req.golden_summary)
        return {"md": md.read_text(encoding="utf-8"), "csv": csv_path.read_text(encoding="utf-8")}
    finally:
        shutil.rmtree(out, ignore_errors=True)


@app.post("/v1/records/revalidate")
async def revalidate_record(req: RevalidateRequest, x_internal_key: str | None = Header(None)):
    _auth(x_internal_key)
    golden = parse_golden_csv(req.golden_csv.encode("utf-8"))
    try:
        rec = revalidate(req.record, req.corrections, golden, load_policy(req.policy_profile))
    except CorrectionError as e:
        raise HTTPException(422, str(e)) from e
    return rec.model_dump(mode="json")


@app.post("/v1/chat")
async def chat(req: ChatRequest, x_internal_key: str | None = Header(None), x_github_token: str | None = Header(None)):
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(401, "Sign in to Copilot to use the chat")
    from agents.chat_agent import ChatAgent
    from agents.copilot_investigator import CopilotInvestigator

    inv = CopilotInvestigator(github_token=x_github_token, model=req.copilot_model)
    agent = ChatAgent(inv)

    async def gen():
        try:
            async for item in agent.stream(req.question, req.history, req.records, req.exceptions_md):
                yield {"event": item["type"], "data": json.dumps(item, ensure_ascii=False, default=str)}
        finally:
            await inv.close()
    return EventSourceResponse(gen())


class ReviewAssistRequest(BaseModel):
    record: dict[str, Any]
    reasons: list[dict[str, Any]] = Field(default_factory=list)
    message: str
    history: list[dict[str, str]] = Field(default_factory=list)
    copilot_model: str | None = None


@app.post("/v1/reviews/assist")
async def review_assist(req: ReviewAssistRequest, x_internal_key: str | None = Header(None),
                        x_github_token: str | None = Header(None)):
    """Turn an analyst's instruction about one flagged record into a proposal (never applied here)."""
    _auth(x_internal_key)
    if not x_github_token:
        raise HTTPException(401, "Sign in to Copilot to use the review assistant")
    from agents.copilot_investigator import CopilotInvestigator
    from agents.review_agent import assist

    inv = CopilotInvestigator(github_token=x_github_token, model=req.copilot_model)
    try:
        return await assist(inv, req.record, req.reasons, req.message, req.history)
    except Exception as e:
        log.exception("review assist failed")
        raise HTTPException(502, f"Review assistant failed: {type(e).__name__}: {str(e)[:200]}") from e
    finally:
        await inv.close()
