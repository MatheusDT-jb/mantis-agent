"""MCP delegation (planning/11 §3): a client-mode run pauses on each AI step, resumes with the client's answer from
a JSON snapshot, and finishes with the same outputs as a normal run — no local models or Copilot involved."""

import asyncio
import base64
import json
from pathlib import Path

import pytest

from agents.client import ClientAnswer, ClientInvestigator, ClientPipelineModels
from core.golden import parse_golden_csv
from core.pipeline import DocumentPipeline, PendingDocument, RunConfig
from core.policy import load_policy
from core.runner import finalize_run, run_batch
from core.snapshot import dump_state, load_state

ROOT = Path(__file__).resolve().parents[2]
DOC = ROOT / "documents" / "02_banco_meridional_jcp.pdf"
GOLDEN_CSV = (ROOT / "golden_records" / "golden records.csv").read_text(encoding="utf-8")

EXTRACT = {
    "issuer_name": "BANCO MERIDIONAL DO BRASIL S.A.", "issuer_cnpj": "60.111.222/0001-55", "isin": "BRBMRDACNPR7",
    "ticker": "BMRD4", "share_class": "PN", "approval_body": "Conselho de Administração",
    "approval_date": "02 de junho de 2026", "record_date": "16/06/2026", "ex_date": "17/06/2026",
    "payment_date": "14/08/2026", "gross_amount_per_share": "R$ 0,1738420000",
    "net_amount_per_share": "R$ 0,1434196500", "withholding_tax_rate": "17,5%",
}


def _extract_answer(confidence: float = 0.95) -> dict:
    from core.extract import LLM_KEYS

    return {k: {"value": EXTRACT.get(k, ""), "confidence": confidence if k in EXTRACT else 0.1} for k in LLM_KEYS}


def _cfg(tmp_path: Path, investigator=None, cloud=None, mode: str = "client", **kw) -> RunConfig:
    return RunConfig(run_id="mcp1", policy=load_policy("case"), golden=parse_golden_csv(GOLDEN_CSV.encode()),
                     investigator=investigator or ClientInvestigator(model="test-model"),
                     cloud=cloud if cloud is not None else ClientPipelineModels(model="test-model"),
                     work_dir=tmp_path, mode=mode, **kw)


def _roundtrip(p: PendingDocument) -> dict:
    """What the backend stores (JSON) and sends back on resume."""
    return load_state(json.loads(json.dumps(dump_state(p.state), ensure_ascii=False)))


async def _resume(tmp_path, pending: PendingDocument, kind: str, result, **cfg_kw):
    ans = ClientAnswer(kind, result, model="test-model", usage={"input_tokens": 100, "output_tokens": 20})
    inv, cloud = ClientInvestigator(model="test-model"), ClientPipelineModels(model="test-model")
    if kind == "investigate":
        inv.answer = ans
    else:
        cloud.answer = ans
    return await DocumentPipeline(_cfg(tmp_path, inv, cloud, **cfg_kw)).resume(_roundtrip(pending), pending.stage)


def test_client_mode_pauses_resumes_and_finalizes(tmp_path):
    events: list[dict] = []
    res = asyncio.run(run_batch([DOC], tmp_path / "out", _cfg(tmp_path, emit=events.append)))
    assert not res.records and len(res.pending) == 1 and not res.outputs
    p = res.pending[0]
    assert (p.kind, p.stage, p.record_id) == ("classify", "classify", "02_banco_meridional_jcp#1")
    assert p.packet["result_schema"]["required"] == ["event_type", "confidence", "reason"]
    assert "UNTRUSTED DATA" in p.packet["instructions"] and "R$ 0,1738420000" in p.packet["document_text"]["text"]
    assert any(e.get("status") == "awaiting_client" and e.get("type") == "run" for e in events)
    assert any(e.get("status") == "awaiting_client" and e.get("stage") == "classify" for e in events)

    p2 = asyncio.run(_resume(tmp_path, p, "classify", {"event_type": "JCP", "confidence": 0.97, "reason": "Lei 9.249/95"}))
    assert isinstance(p2, PendingDocument) and (p2.kind, p2.stage) == ("extract", "extract")
    assert p2.state["classification"].event_type == "JCP"
    assert "Event type (already classified): JCP" in p2.packet["prompt"]

    out = asyncio.run(_resume(tmp_path, p2, "extract", _extract_answer()))
    if isinstance(out, PendingDocument):  # self-reported confidence is capped at 0.90 → double-check delegated
        assert out.kind == "investigate" and out.packet["result_schema"]["required"] == ["classification", "fields", "summary"]
        assert out.packet["context"]["flagged_fields"]
        verdict = {"classification": {"verdict": "CONFIRMED", "event_type": "JCP", "confidence": 0.97,
                                      "evidence_quotes": ["nos termos do art. 9º da Lei nº 9.249/95."], "note": "JCP"},
                   "fields": [{"field": f["field"], "verdict": "CONFIRMED", "value": None, "confidence_after": 0.97,
                               "evidence_quotes": [EXTRACT[f["field"]]], "note": "matches the notice"}
                              for f in out.packet["context"]["flagged_fields"] if f["field"] in EXTRACT],
                   "summary": "All values confirmed."}
        out = asyncio.run(_resume(tmp_path, out, "investigate", verdict))
    assert not isinstance(out, PendingDocument)
    assert out.run.pipeline_mode == "client" and out.classification.event_type == "JCP"
    assert out.fields["gross_amount_per_share"].value == "0.1738420000"
    assert out.routing.decision in ("AUTO_APPROVED", "APPROVED_WITH_NOTES")
    assert any(u["provider"] == "mcp-client" for u in out.audit.llm_usage)

    files = finalize_run([out], tmp_path / "final", "mcp1", {}, res.inputs, res.meta)
    names = {f.name for f in files}
    assert {"exceptions_report.md", "exceptions_report.csv", "run_manifest.json"} <= names and len(names) == 4
    manifest = json.loads((tmp_path / "final" / "run_manifest.json").read_text(encoding="utf-8"))
    assert manifest["inputs"][0]["file"] == DOC.name and len(manifest["outputs"]) == len(files) - 1


def _paused_at_investigation(tmp_path) -> PendingDocument:
    """Hybrid-free path to an investigation: client classification + a low-confidence client extraction."""
    res = asyncio.run(run_batch([DOC], tmp_path / "out", _cfg(tmp_path)))
    p = asyncio.run(_resume(tmp_path, res.pending[0], "classify", {"event_type": "JCP", "confidence": 0.97, "reason": ""}))
    out = asyncio.run(_resume(tmp_path, p, "extract", _extract_answer(confidence=0.5)))
    assert isinstance(out, PendingDocument) and out.kind == "investigate"
    return out


def test_fabricated_quote_is_not_accepted(tmp_path):
    p = _paused_at_investigation(tmp_path)
    verdict = {"classification": {"verdict": "NOT_REVIEWED", "event_type": "JCP", "confidence": 0, "evidence_quotes": [],
                                  "note": ""},
               "fields": [{"field": "gross_amount_per_share", "verdict": "CORRECTED", "value": "R$ 9,9900000000",
                           "confidence_after": 0.99, "evidence_quotes": ["Valor bruto R$ 9,9900000000"], "note": "x"}],
               "summary": "fabricated"}
    rec = asyncio.run(_resume(tmp_path, p, "investigate", verdict))
    f = rec.fields["gross_amount_per_share"]
    assert f.value == "0.1738420000"  # the invented value never replaces the grounded one
    assert rec.investigation.agent == "mcp-client"
    assert not rec.investigation.verdicts[0].evidence_verified
    assert any(a.author == "mcp-client" and not a.evidence_verified for a in f.annotations)


def test_skipped_investigation_goes_to_human_review(tmp_path):
    p = _paused_at_investigation(tmp_path)
    rec = asyncio.run(_resume(tmp_path, p, "investigate", None))
    assert rec.investigation.error and "did not answer" in rec.investigation.error
    assert rec.routing.decision == "HUMAN_REVIEW"


def test_skipped_classification_goes_to_human_review(tmp_path):
    res = asyncio.run(run_batch([DOC], tmp_path / "out", _cfg(tmp_path)))
    rec = asyncio.run(_resume(tmp_path, res.pending[0], "classify", None))
    assert rec.routing.decision == "HUMAN_REVIEW" and rec.routing.reasons[0].code == "LLM_UNAVAILABLE"


@pytest.fixture
def api(monkeypatch):
    from fastapi.testclient import TestClient

    import app.main as main

    monkeypatch.setattr(main, "INTERNAL_KEY", "k")
    return TestClient(main.app), {"X-Internal-Key": "k"}


def test_tool_and_page_endpoints(tmp_path, api):
    client, h = api
    p = _paused_at_investigation(tmp_path)
    snap = dump_state(p.state)
    r = client.post("/v1/tools/search-document", headers=h,
                    json={"snapshot": snap, "golden_csv": GOLDEN_CSV, "args": {"query": "valor bruto"}})
    assert r.status_code == 200 and r.json()["result"][0]["page"] == 1
    r = client.post("/v1/tools/check-amounts", headers=h, json={"snapshot": snap, "golden_csv": GOLDEN_CSV, "args": {
        "gross_amount_per_share": "0.1738420000", "net_amount_per_share": "0.1434196500", "withholding_tax_rate": "0.175"}})
    assert r.status_code == 200 and any(x["result"] == "PASS" for x in r.json()["result"])
    assert client.post("/v1/tools/rm-rf", headers=h, json={"snapshot": snap}).status_code == 404
    assert client.post("/v1/tools/search-document", json={"snapshot": snap}).status_code == 401

    b64 = base64.b64encode(DOC.read_bytes()).decode()
    r = client.post("/v1/pages", headers=h, json={"file_name": DOC.name, "content_b64": b64, "page": 1, "dpi": 72})
    assert r.status_code == 200 and base64.b64decode(r.json()["data_b64"])[:8] == b"\x89PNG\r\n\x1a\n"
    assert client.post("/v1/pages", headers=h, json={"file_name": DOC.name, "content_b64": b64, "page": 9}).status_code == 422


def test_resume_and_finalize_endpoints(tmp_path, api):
    client, h = api
    res = asyncio.run(run_batch([DOC], tmp_path / "out", _cfg(tmp_path)))
    body = {"record_id": "02_banco_meridional_jcp#1", "kind": "classify", "stage": "classify",
            "snapshot": {**dump_state(res.pending[0].state), "run_models": {"classifier": "mcp-client:test"}},
            "answer": {"event_type": "JCP", "confidence": 0.97, "reason": ""}, "golden_csv": GOLDEN_CSV,
            "pipeline_mode": "client", "investigator": "client", "client_model": "test-model"}
    r = client.post("/v1/runs/mcp1/resume", headers=h, json=body)
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["status"] == "pending" and j["delegation"]["kind"] == "extract"
    assert j["delegation"]["snapshot"]["run_models"] == {"classifier": "mcp-client:test"}
    assert any(e.get("stage") == "classify" and e.get("status") in ("success", "warning") for e in j["events"])

    body.update(kind="extract", stage="extract", snapshot=j["delegation"]["snapshot"], answer=None,
                skipped_reason="the client skipped the task")
    j = client.post("/v1/runs/mcp1/resume", headers=h, json=body).json()
    assert j["status"] == "done" and j["record"]["routing"]["decision"] == "HUMAN_REVIEW"

    r = client.post("/v1/runs/mcp1/finalize", headers=h, json={"records": [j["record"]], "inputs": res.inputs,
                                                               "meta": res.meta})
    assert r.status_code == 200
    names = {f["name"] for f in r.json()["files"]}
    assert {"exceptions_report.md", "exceptions_report.csv", "run_manifest.json"} <= names and len(names) == 4
    assert r.json()["summary"]["HUMAN_REVIEW"] == 1
    import hashlib

    files = {f["name"]: f["content"] for f in r.json()["files"]}
    manifest = json.loads(files["run_manifest.json"])
    for o in manifest["outputs"]:  # the client checks what it writes against the manifest
        assert hashlib.sha256(files[o["file"]].encode("utf-8")).hexdigest() == o["sha256"], o["file"]
