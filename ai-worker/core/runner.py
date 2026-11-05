"""Batch runner shared by the CLI and the FastAPI service."""

from __future__ import annotations

import shutil
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .models import CorporateActionRecord
from .parsing.registry import SUPPORTED_EXTENSIONS, UnsupportedDocument, expand
from .pipeline import PIPELINE_VERSION, DocumentPipeline, PendingDocument, RunCancelled, RunConfig
from .report import file_hash, write_exceptions, write_manifest, write_record


@dataclass
class RunResult:
    run_id: str
    records: list[CorporateActionRecord] = field(default_factory=list)
    outputs: list[Path] = field(default_factory=list)
    out_dir: Path | None = None
    # Documents paused on a step delegated to the MCP client; the run finishes later via finalize_run.
    pending: list[PendingDocument] = field(default_factory=list)
    inputs: list[dict] = field(default_factory=list)
    meta: dict = field(default_factory=dict)


def collect_inputs(paths: list[Path]) -> list[Path]:
    files: list[Path] = []
    for p in paths:
        if p.is_dir():
            files.extend(sorted(f for f in p.iterdir() if f.is_file() and not f.name.startswith(".")))
        elif p.is_file():
            files.append(p)
    return files


async def run_batch(inputs: list[Path], out_dir: Path, cfg: RunConfig) -> RunResult:
    out_dir.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"cae_{cfg.run_id}_"))
    cfg.work_dir = work
    result = RunResult(run_id=cfg.run_id, out_dir=out_dir)
    files = collect_inputs(inputs)
    expanded: list[Path] = []
    for f in files:
        try:
            expanded.extend(expand(f, work))
        except (UnsupportedDocument, Exception):  # noqa: BLE001 - the parse node reports it
            expanded.append(f)
    cfg.emit({"type": "run", "run_id": cfg.run_id, "status": "running", "documents": [p.name for p in expanded],
              "stages": ["parse", "classify", "extract", "validate", "investigate", "route"],
              "at": datetime.now(timezone.utc).isoformat()})
    pipeline = DocumentPipeline(cfg)
    seen: dict[str, str] = {}
    try:
        for path in expanded:
            if cfg.cancelled():
                break
            try:
                rec = await pipeline.process(path)
            except RunCancelled:
                break  # stop at the current document; finished ones keep their outputs
            if isinstance(rec, PendingDocument):
                result.pending.append(rec)
                continue
            if rec.document.sha256 in seen:
                rec.audit.warnings.append(f"Duplicate of {seen[rec.document.sha256]} (same SHA-256)")
            seen.setdefault(rec.document.sha256, rec.document.file_name)
            result.records.append(rec)
            result.outputs.append(write_record(rec, out_dir))
            cfg.emit({"type": "document", "run_id": cfg.run_id, "record_id": rec.record_id,
                      "document": rec.document.file_name, "decision": rec.routing.decision,
                      "priority": rec.routing.priority, "confidence": rec.routing.document_confidence,
                      "output": result.outputs[-1].name, "at": datetime.now(timezone.utc).isoformat()})
        result.inputs = [{"file": f.name, "sha256": file_hash(f)} for f in files]
        result.meta = {
            "pipeline_version": PIPELINE_VERSION, "policy_profile": cfg.policy.profile, "extractor_model": cfg.model,
            "investigator": cfg.investigator.name, "golden_records": cfg.golden.summary,
            "supported_extensions": SUPPORTED_EXTENSIONS,
        }
        if result.pending and not cfg.cancelled():
            # Reports are written once the MCP client has answered every delegated step (finalize_run).
            cfg.emit({"type": "run", "run_id": cfg.run_id, "status": "awaiting_client",
                      "pending": [{"record_id": d.record_id, "document": d.document, "kind": d.kind, "stage": d.stage}
                                  for d in result.pending],
                      "at": datetime.now(timezone.utc).isoformat()})
            return result
        md, csv_path = write_exceptions(result.records, out_dir, cfg.run_id, cfg.golden.summary)
        result.outputs += [md, csv_path]
        result.outputs.append(write_manifest(out_dir, cfg.run_id, files, result.outputs, result.meta))
        cfg.emit({"type": "run", "run_id": cfg.run_id, "status": "cancelled" if cfg.cancelled() else "completed",
                  "summary": {d: sum(1 for r in result.records if r.routing.decision == d)
                              for d in ("AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW", "REJECTED")},
                  "outputs": [p.name for p in result.outputs], "at": datetime.now(timezone.utc).isoformat()})
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return result


def finalize_run(records: list[CorporateActionRecord], out_dir: Path, run_id: str, golden_summary: dict,
                 inputs: list[dict], meta: dict) -> list[Path]:
    """Outputs of a run whose documents finished at different times (MCP delegation): the same files run_batch writes."""
    out_dir.mkdir(parents=True, exist_ok=True)
    outputs = [write_record(r, out_dir) for r in records]
    md, csv_path = write_exceptions(records, out_dir, run_id, golden_summary)
    outputs += [md, csv_path]
    outputs.append(write_manifest(out_dir, run_id, inputs, outputs, meta))
    return outputs
