"""Output writers: one JSON per record, a short exceptions report (MD + CSV) and a run manifest."""

from __future__ import annotations

import csv
import hashlib
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from .models import CorporateActionRecord

SUGGESTED_ACTIONS = {
    "GR-001": "Register the issuer in the golden records (or reject the notice) and re-run",
    "GR-002": "Confirm the ISIN with the issuer/B3; fix the golden record or the notice",
    "GR-003": "Confirm the ticker; the notice and the golden record disagree",
    "DT-001": "Check the approval and record dates with the issuer (IR)",
    "DT-002": "Record date must precede the ex date: confirm with the issuer",
    "DT-003": "Ex date is not the next B3 trading day: confirm the dates",
    "DT-004": "Payment before ex date: likely typo — confirm with the issuer IR before booking",
    "DT-005": "Await the complementary notice with the payment date; keep the event pending",
    "DT-008": "Body text and table disagree: confirm which date is correct",
    "AM-001": "Net ≠ gross × (1 − IRRF): confirm amounts before calculation",
    "AM-002": "Unexpected JCP withholding rate: confirm tax treatment",
    "RT-001": "Ratio direction inconsistent with the event type",
    "PENDING_REQUIRED": "Await the complementary notice; keep the event pending",
    "LOW_CONFIDENCE": "Verify the field against the document (evidence and confidence breakdown in the JSON)",
    "ILLEGIBLE": "Read the value from the original document image",
    "MISSING": "Value absent in the notice: request it from the issuer",
    "CLASSIFICATION_LOW_CONFIDENCE": "Confirm the event type (tax treatment depends on it)",
    "INVESTIGATION_UNAVAILABLE": "Review the flagged items manually (automatic investigation unavailable)",
    "NOT_A_CORPORATE_ACTION": "Triage: discard or route to the right team",
    "MULTI_EVENT_SUSPECTED": "Split the notice into one record per event",
}


def _default(o):
    return str(o)


def _csv_safe(v) -> str:
    # File names and messages come from untrusted documents: stop Excel/Sheets from evaluating them as formulas (OWASP).
    s = "" if v is None else str(v)
    return "'" + s if s[:1] in ("=", "+", "-", "@", "\t", "\r") else s


def write_record(rec: CorporateActionRecord, out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    name = rec.record_id.replace("#1", "") if rec.record_id.endswith("#1") else rec.record_id.replace("#", "__")
    p = out_dir / f"{name}.json"
    p.write_text(json.dumps(rec.model_dump(mode="json"), ensure_ascii=False, indent=2, default=_default), encoding="utf-8")
    return p


def exception_rows(records: list[CorporateActionRecord]) -> list[dict[str, str]]:
    rows = []
    for r in records:
        doc = r.document.file_name
        dec = r.routing.decision
        for reason in r.routing.reasons:
            rows.append({"document": doc, "record_id": r.record_id, "decision": dec, "priority": reason.priority,
                         "field": reason.field or "", "code": reason.code, "issue": reason.message,
                         "suggested_action": SUGGESTED_ACTIONS.get(reason.code, "Review in the record JSON")})
        if dec == "APPROVED_WITH_NOTES":
            for t in r.investigation.trigger_reasons:
                rows.append({"document": doc, "record_id": r.record_id, "decision": dec, "priority": "INFO", "field": "",
                             "code": "RESOLVED", "issue": f"Resolved by investigation: {t}",
                             "suggested_action": "None (see investigation annotations)"})
    order = {"HIGH": 0, "MEDIUM": 1, "LOW": 2, "INFO": 3}
    rows.sort(key=lambda x: (order.get(x["priority"], 9), x["document"]))
    return rows


def write_exceptions(records: list[CorporateActionRecord], out_dir: Path, run_id: str, golden_summary: dict) -> tuple[Path, Path]:
    rows = exception_rows(records)
    csv_path = out_dir / "exceptions_report.csv"
    with csv_path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["priority", "document", "record_id", "decision", "field", "code", "issue",
                                          "suggested_action"])
        w.writeheader()
        for row in rows:
            w.writerow({k: _csv_safe(row[k]) for k in w.fieldnames})
    counts = Counter(r.routing.decision for r in records)
    md = [f"# Exceptions report — run `{run_id}`", "",
          f"Generated {datetime.now(timezone.utc).isoformat(timespec='seconds')} · golden records `{golden_summary.get('source')}` "
          f"({golden_summary.get('rows')} rows, sha256 {str(golden_summary.get('sha256'))[:12]}…)", "",
          "| Decision | Documents |", "|---|---|"]
    for d in ("AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW", "REJECTED"):
        md.append(f"| {d} | {counts.get(d, 0)} |")
    md += ["", "## Documents", "", "| Document | Type | Decision | Doc. confidence | Main reason |", "|---|---|---|---|---|"]
    for r in records:
        t = r.classification.event_type if r.classification else "—"
        if r.routing.reasons:
            main = r.routing.reasons[0].message
        elif r.routing.decision == "APPROVED_WITH_NOTES" and r.investigation.trigger_reasons:
            main = "Resolved by investigation: " + "; ".join(r.investigation.trigger_reasons[:2])
        else:
            main = "All checks passed" + (f" ({len(r.routing.notes)} minor note(s))" if r.routing.notes else "")
        md.append(f"| {r.document.file_name} | {t} | **{r.routing.decision}**"
                  f"{' (' + r.routing.priority + ')' if r.routing.priority else ''} | {r.routing.document_confidence:.2f} | "
                  f"{_cell(main)} |")
    md += ["", "## Exceptions", "", "| Priority | Document | Field | Code | Issue | Suggested action |", "|---|---|---|---|---|---|"]
    for row in rows:
        md.append(f"| {row['priority']} | {row['document']} | {row['field'] or '—'} | {row['code']} | {_cell(row['issue'])} | "
                  f"{_cell(row['suggested_action'])} |")
    if not rows:
        md.append("| — | — | — | — | No exceptions | — |")
    md_path = out_dir / "exceptions_report.md"
    md_path.write_text("\n".join(md) + "\n", encoding="utf-8")
    return md_path, csv_path


def _cell(s: str) -> str:
    s = s.replace("|", "\\|").replace("\n", " ")
    return s if len(s) <= 220 else s[:217] + "…"


def file_hash(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def write_manifest(out_dir: Path, run_id: str, inputs: list[Path] | list[dict], outputs: list[Path], meta: dict) -> Path:
    """`inputs`: files, or {"file", "sha256"} entries recorded when a paused MCP run started."""
    manifest = {
        "run_id": run_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
        **meta,
        "inputs": [dict(p) if isinstance(p, dict) else {"file": p.name, "sha256": file_hash(p)} for p in inputs],
        "outputs": [{"file": p.name, "sha256": file_hash(p)} for p in outputs],
    }
    p = out_dir / "run_manifest.json"
    p.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return p
