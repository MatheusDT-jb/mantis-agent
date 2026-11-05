"""Records the welcome tour's demo run: processes the 3 demo notices through the real pipeline (hybrid mode + Copilot)
and stores every event, record and output so the backend can replay it without the AI worker or Copilot.

Run from ai-worker/ (needs Ollama + Laya, and Copilot via COPILOT_GITHUB_TOKEN or the logged-in Copilot user):
    uv run python tests/demo/record_demo_run.py
Writes backend/Cae.Backend/Demo/{events.json, records/*.json, outputs/*}. Re-run after changing the pipeline output.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import tempfile
from pathlib import Path

from agents.factory import build_copilot
from core.golden import load_golden
from core.pipeline import RunConfig
from core.policy import load_policy
from core.runner import run_batch

ROOT = Path(__file__).resolve().parents[3]
DEMO = ROOT / "backend" / "Cae.Backend" / "Demo"
EXPECTED = {
    "demo_01_alfa_energia_dividendo.pdf": "AUTO_APPROVED",
    "demo_02_beta_siderurgia_proventos.pdf": "APPROVED_WITH_NOTES",
    "demo_03_gama_varejo_dividendo_datas.pdf": "HUMAN_REVIEW",
}


async def main() -> int:
    logging.disable(logging.INFO)
    events: list[dict] = []
    wiring = build_copilot("hybrid", True, os.environ.get("COPILOT_GITHUB_TOKEN"), allow_logged_in_user=True)
    ok, who, _ = await wiring.client_owner.check()
    if not ok:
        print(f"Copilot unavailable: {who}")
        return 2
    cfg = RunConfig(run_id="demo", policy=load_policy("case"), golden=load_golden(DEMO / "golden_records.csv"),
                    investigator=wiring.investigator, emit=events.append, mode="hybrid")
    out = Path(tempfile.mkdtemp(prefix="cae_demo_"))
    try:
        res = await run_batch(sorted((DEMO / "documents").glob("*.pdf")), out, cfg)
    finally:
        await wiring.close()

    ok = True
    for rec in res.records:
        want = EXPECTED.get(rec.document.file_name)
        got = rec.routing.decision
        ok &= got == want
        print(f"{'OK ' if got == want else 'BAD'} {rec.document.file_name}: {got} (expected {want}) "
              f"conf {rec.routing.document_confidence:.2f} reasons {[r.code for r in rec.routing.reasons]}")
    if not ok:
        print("Outcomes differ from the tour script: fixtures NOT written.")
        return 1

    for sub in ("records", "outputs"):
        shutil.rmtree(DEMO / sub, ignore_errors=True)
        (DEMO / sub).mkdir(parents=True)
    for rec in res.records:
        (DEMO / "records" / f"{Path(rec.document.file_name).stem}.json").write_text(
            json.dumps(rec.model_dump(mode="json"), ensure_ascii=False, indent=2), encoding="utf-8")
    for p in res.outputs:
        if not p.name.startswith("demo_"):
            shutil.copy(p, DEMO / "outputs" / p.name)
    for e in events:
        e.pop("event_id", None)
    (DEMO / "events.json").write_text(json.dumps(events, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {len(events)} events, {len(res.records)} records, outputs: {[p.name for p in (DEMO / 'outputs').iterdir()]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
