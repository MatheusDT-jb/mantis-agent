import asyncio
from pathlib import Path

from core.golden import load_golden
from core.pipeline import RunConfig
from core.policy import load_policy
from core.runner import run_batch

REPO = Path(__file__).resolve().parents[2]
DOCS = sorted((REPO / "documents").glob("0[12]_*.pdf"))


def test_cancel_during_a_document_ends_the_run_as_cancelled(tmp_path):
    """Cancelling while a document is mid-pipeline must stop cleanly (run status 'cancelled'), not crash the run.
    Regression: the stage guard raised asyncio.CancelledError, which LangGraph wrapped into a generic error."""
    events: list[dict] = []

    def cancelled() -> bool:  # flips right after the first document is parsed → the classify stage sees it
        return any(e.get("type") == "step" and e.get("stage") == "parse" and e.get("status") != "running" for e in events)

    cfg = RunConfig(run_id="cancel-test", policy=load_policy("case"),
                    golden=load_golden(REPO / "golden_records" / "golden records.csv"),
                    emit=events.append, cancelled=cancelled)
    result = asyncio.run(run_batch(DOCS, tmp_path / "out", cfg))

    run_events = [e for e in events if e["type"] == "run"]
    assert run_events[-1]["status"] == "cancelled"
    assert result.records == []  # the interrupted document produces no record
    assert not any(e.get("stage") == "classify" and e.get("status") == "running" for e in events)
    assert (tmp_path / "out" / "exceptions_report.md").exists()  # outputs still written for what finished
