"""Local execution by an MCP client (planning/13 §8.3): the client's results go through the server pipeline in place of
the model calls — grounded, checked against golden records and rules, routed by the server — never trusted as such."""

import asyncio
import base64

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


def test_kit_and_local_run_endpoints(api):  # noqa: F811
    client, h = api
    r = client.post("/v1/kit", headers=h, json={"policy_profile": "case"})
    assert r.status_code == 200 and r.json()["version"] == "local-kit.v1"
    assert client.post("/v1/kit", headers=h, json={"policy_profile": "nope"}).status_code == 422
    run = {"run_id": "x", "documents": [], "golden_csv": GOLDEN_CSV, "callback_url": "http://localhost", "pipeline_mode": "local"}
    assert client.post("/v1/runs", headers=h, json=run).status_code == 422  # local mode needs local_results
    text = base64.b64encode(b"AVISO\nlinha dois").decode()
    parts = client.post("/v1/preview", headers=h, json={"file_name": "a.txt", "content_b64": text}).json()["parts"]
    assert "linha dois" in parts[0]["page_texts"][0]["text"]
