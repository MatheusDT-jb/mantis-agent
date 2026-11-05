"""Local execution by an MCP client (planning/13 §8.3): the client's results go through the server pipeline in place of
the model calls — grounded, checked against golden records and rules, routed by the server — never trusted as such.
`POST /v1/records/verify` does it synchronously and says what was confirmed and what changed."""

import asyncio
import base64
import hashlib
import json

import httpx

from agents.copilot_pipeline import CLASSIFY_SCHEMA, CLASSIFY_SYSTEM, EXTRACT_FULL_SYSTEM, EXTRACT_SCHEMA
from agents.local import LocalResultModels, kit
from core.golden import parse_golden_csv
from core.pipeline import PendingDocument, RunConfig
from core.policy import load_policy
from core.runner import run_batch
from ports.investigator import NullInvestigator

from .test_delegation import DOC, EXTRACT, GOLDEN_CSV, _extract_answer, api  # noqa: F401 - pytest fixture

CLASSIFY = {"event_type": "JCP", "confidence": 0.97, "reason": "Lei 9.249/95"}


def _run(tmp_path, results: dict) -> object:
    cfg = RunConfig(run_id="local1", policy=load_policy("case"), golden=parse_golden_csv(GOLDEN_CSV.encode()),
                    investigator=NullInvestigator("Local execution"), cloud=LocalResultModels(results, "local-model"),
                    work_dir=tmp_path, mode="client")
    res = asyncio.run(run_batch([DOC], tmp_path / "out", cfg))
    assert not res.pending and len(res.records) == 1
    return res.records[0]


def test_local_results_are_grounded_validated_and_routed_by_the_server(tmp_path):
    rec = _run(tmp_path, {DOC.name: {"classification": CLASSIFY, "extraction": _extract_answer(1.0),
                                     "usage": {"input_tokens": 900, "output_tokens": 60}}})
    assert not isinstance(rec, PendingDocument)
    assert rec.classification.event_type == "JCP"
    assert rec.fields["gross_amount_per_share"].value == "0.1738420000"  # normalized from the document text
    assert rec.fields["gross_amount_per_share"].evidence  # found in the stored document
    assert rec.validation.golden_record.status == "MATCH"
    assert rec.routing.decision in ("AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW")
    assert any(u["provider"] == "mcp-client" and u["input_tokens"] == 900 for u in rec.audit.llm_usage)


def test_a_fabricated_value_is_not_accepted(tmp_path):
    fake = _extract_answer(0.99)
    fake["gross_amount_per_share"] = {"value": "R$ 9,9900000000", "confidence": 1.0}
    rec = _run(tmp_path, {DOC.name: {"classification": CLASSIFY, "extraction": fake}})
    assert rec.fields["gross_amount_per_share"].value != "9.9900000000" or not rec.fields["gross_amount_per_share"].evidence
    assert rec.routing.decision in ("HUMAN_REVIEW", "REJECTED")


def test_a_document_without_a_result_goes_to_human_review(tmp_path):
    rec = _run(tmp_path, {"another.pdf": {"classification": CLASSIFY, "extraction": _extract_answer()}})
    assert rec.routing.decision == "HUMAN_REVIEW" and rec.routing.reasons[0].code == "LLM_UNAVAILABLE"


def test_kit_uses_the_pipeline_prompts_and_schemas():
    k = kit("case")
    classify, extract = k["steps"]
    assert (classify["instructions"], classify["result_schema"]) == (CLASSIFY_SYSTEM, CLASSIFY_SCHEMA)
    assert (extract["instructions"], extract["result_schema"]) == (EXTRACT_FULL_SYSTEM, EXTRACT_SCHEMA)
    assert "UNTRUSTED DATA" in k["instructions"]
    assert set(k["result_format"]["required"]) == {"document_id", "classification", "extraction"}
    assert "gross_amount_per_share" in k["required_fields"]["JCP"] and k["policy"]["profile"] == "case"
    assert set(EXTRACT) <= set(k["fields"])


def _serve_documents(monkeypatch, files: dict[str, bytes]) -> list[str]:
    """The backend's /internal/documents/{id}/content, answered in-process for the worker's downloads."""
    real = httpx.AsyncClient
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers.get("x-internal-key", ""))
        doc_id = req.url.path.split("/")[-2]
        return httpx.Response(200, content=files[doc_id]) if doc_id in files else httpx.Response(404)

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    return seen


def _verify_body(results: dict) -> dict:
    return {"run_id": "exec-1", "documents": [{"id": "d1", "file_name": DOC.name, "url": "/internal/documents/d1/content"}],
            "results": results, "golden_csv": GOLDEN_CSV, "callback_url": "http://backend"}


def test_verify_endpoint_returns_verified_records_outputs_and_what_changed(api, monkeypatch):  # noqa: F811
    client, h = api
    seen = _serve_documents(monkeypatch, {"d1": DOC.read_bytes()})
    fake = _extract_answer(0.99)
    fake["gross_amount_per_share"] = {"value": "R$ 9,9900000000", "confidence": 1.0}  # not in the notice
    r = client.post("/v1/records/verify", headers=h, json=_verify_body({
        DOC.name: {"classification": CLASSIFY, "extraction": fake, "model": "local-llm", "proposed_decision": "AUTO_APPROVED",
                   "usage": {"input_tokens": 700, "output_tokens": 40}},
        "missing.pdf": {"classification": CLASSIFY, "extraction": {}}}))
    assert r.status_code == 200, r.text
    body = r.json()
    assert seen == ["k"]  # documents downloaded from the backend with the internal key
    rec = body["records"][0]
    assert rec["run"]["run_id"] == "exec-1" and rec["fields"]["gross_amount_per_share"]["value"] != "9.9900000000"
    v = body["verification"][0]
    assert v["decision"] == rec["routing"]["decision"] != "AUTO_APPROVED"
    assert any(f["field"] == "gross_amount_per_share" and f["outcome"] == "rejected" for f in v["fields"])
    assert any(f["field"] == "isin" and f["outcome"] == "confirmed" and f["quote"] for f in v["fields"])
    assert any("dropped: gross_amount_per_share" in c for c in v["changes"])
    assert any(c.startswith("decision AUTO_APPROVED →") for c in v["changes"])
    assert body["unused_results"] == ["missing.pdf"]
    names = {f["name"] for f in body["files"]}
    assert {"exceptions_report.md", "exceptions_report.csv", "run_manifest.json"} <= names and len(names) == 4
    manifest = json.loads(next(f["content"] for f in body["files"] if f["name"] == "run_manifest.json"))
    record_file = next(f for f in body["files"] if f["name"].endswith(".json") and f["name"] != "run_manifest.json")
    listed = {o["file"]: o["sha256"] for o in manifest["outputs"]}
    assert listed[record_file["name"]] == hashlib.sha256(record_file["content"].encode()).hexdigest()
    types = {e["type"] for e in body["events"]}
    assert {"run", "step", "document", "usage"} <= types and len({e["event_id"] for e in body["events"]}) == len(body["events"])


def test_verify_endpoint_rejects_empty_or_invalid_input(api, monkeypatch):  # noqa: F811
    client, h = api
    _serve_documents(monkeypatch, {})
    assert client.post("/v1/records/verify", headers=h, json=_verify_body({})).status_code == 422
    bad = _verify_body({DOC.name: {"classification": CLASSIFY, "extraction": {}}})
    assert client.post("/v1/records/verify", headers=h, json={**bad, "golden_csv": "nope"}).status_code == 422
    assert client.post("/v1/records/verify", headers=h, json=bad).status_code == 502  # the document can't be downloaded
    assert client.post("/v1/records/verify", json=bad).status_code == 401


def test_kit_and_preview_endpoints(api):  # noqa: F811
    client, h = api
    r = client.post("/v1/kit", headers=h, json={"policy_profile": "case"})
    assert r.status_code == 200 and r.json()["version"] == "local-kit.v1"
    assert client.post("/v1/kit", headers=h, json={"policy_profile": "nope"}).status_code == 422
    text = base64.b64encode(b"AVISO\nlinha dois").decode()
    parts = client.post("/v1/preview", headers=h, json={"file_name": "a.txt", "content_b64": text}).json()["parts"]
    assert "linha dois" in parts[0]["page_texts"][0]["text"]


def test_verify_reports_a_kept_event_type_the_wording_contradicts(api, monkeypatch):  # noqa: F811
    client, h = api
    _serve_documents(monkeypatch, {"d1": DOC.read_bytes()})
    wrong = {"event_type": "DIVIDENDO", "confidence": 0.95, "reason": "guess"}
    r = client.post("/v1/records/verify", headers=h, json=_verify_body({DOC.name: {"classification": wrong, "extraction": _extract_answer()}}))
    v = r.json()["verification"][0]
    assert v["decision"] != "AUTO_APPROVED"
    assert any("wording points to JCP" in c for c in v["changes"]) or v["event_type"] == "JCP", v
