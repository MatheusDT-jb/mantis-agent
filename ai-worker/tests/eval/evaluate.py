"""Evaluation harness: field accuracy, classification accuracy, routing accuracy and the no-hallucination check."""

from __future__ import annotations

import json
from decimal import Decimal, InvalidOperation
from pathlib import Path


def _eq(expected, actual) -> bool:
    if expected is None:
        return actual is None
    if isinstance(expected, dict) or isinstance(actual, dict):
        return expected == actual
    try:
        return Decimal(str(expected)) == Decimal(str(actual))
    except (InvalidOperation, ValueError):
        return str(expected).upper() == str(actual).upper()


def evaluate(out_dir: Path, expected_dir: Path) -> dict:
    expected = json.loads((expected_dir / "expected.json").read_text(encoding="utf-8"))
    records = {}
    for p in out_dir.glob("*.json"):
        if p.name in ("run_manifest.json",):
            continue
        data = json.loads(p.read_text(encoding="utf-8"))
        if "document" in data:
            records[data["document"]["file_name"]] = data
    total = ok = cls_ok = route_ok = hall = grounded = 0
    mismatches: list[str] = []
    for doc, exp in expected.items():
        rec = records.get(doc)
        if not rec:
            mismatches.append(f"{doc}: no output")
            continue
        et = (rec.get("classification") or {}).get("event_type")
        if et == exp["event_type"]:
            cls_ok += 1
        else:
            mismatches.append(f"{doc}: event_type {et} != {exp['event_type']}")
        fields = rec.get("fields", {})
        for name, ev in exp["fields"].items():
            total += 1
            f = fields.get(name, {})
            if isinstance(ev, dict) and "status" in ev:
                good = f.get("status") == ev["status"]
                actual = f.get("status")
            else:
                actual = f.get("value") if f.get("status") in ("EXTRACTED", "INFERRED") else None
                good = _eq(ev, actual)
            ok += good
            if not good:
                mismatches.append(f"{doc}: {name} = {actual!r} (expected {ev!r}; status {f.get('status')})")
        for name, f in fields.items():
            if f.get("status") == "EXTRACTED":
                grounded += 1
                if not f.get("evidence"):
                    hall += 1
                    mismatches.append(f"{doc}: {name} EXTRACTED without evidence")
        no_copilot = str(rec["run"]["models"].get("investigator", "")).startswith("none") or \
            bool(rec.get("investigation", {}).get("error"))
        allowed = exp["routing_no_copilot"] if no_copilot else exp["routing"]
        decision = rec["routing"]["decision"]
        if decision in allowed:
            route_ok += 1
        else:
            mismatches.append(f"{doc}: routing {decision} not in {allowed}")
        failing = {r["rule_id"] for r in (rec.get("validation") or {}).get("rules", []) +
                   ((rec.get("validation") or {}).get("golden_record") or {}).get("checks", []) if r["result"] == "FAIL"}
        for rid in exp.get("must_fail_rules", []):
            if rid not in failing:
                mismatches.append(f"{doc}: rule {rid} expected to FAIL")
    n = len(expected)
    return {
        "summary": {"documents": n, "field_accuracy": round(ok / total, 4) if total else 0,
                    "classification_accuracy": round(cls_ok / n, 4), "routing_accuracy": round(route_ok / n, 4),
                    "extracted_without_evidence": hall, "extracted_fields": grounded},
        "mismatches": mismatches,
    }
