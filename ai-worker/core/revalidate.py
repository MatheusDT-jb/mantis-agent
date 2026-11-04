"""Re-validate a record after human corrections (no LLM): apply values, re-run rules, fusion and routing."""

from __future__ import annotations

from typing import Any

from .confidence import document_confidence, fuse
from .extract import to_jsonable, typed_value
from .golden import GoldenSet
from .models import Annotation, CorporateActionRecord, Validation
from .policy import Policy
from .routing import decide
from .rules.engine import RuleContext, run_all


class CorrectionError(ValueError):
    pass


def revalidate(record: dict[str, Any], corrections: list[dict[str, Any]], golden: GoldenSet, policy: Policy,
               full_text: str = "") -> CorporateActionRecord:
    rec = CorporateActionRecord.model_validate(record)
    if rec.classification is None:
        raise CorrectionError("Record has no classification; cannot revalidate")
    et = rec.classification.event_type
    for c in corrections:
        name, value = c["field"], c.get("value")
        if name == "event_type":
            rec.classification.event_type = value
            rec.classification.confidence = 1.0
            rec.classification.justification += f"; event type set by human ({c.get('by', 'reviewer')}): {c.get('justification', '')}"
            et = value
            continue
        f = rec.fields.get(name)
        if f is None:
            raise CorrectionError(f"Unknown field {name}")
        old = f.value
        if value in (None, ""):
            f.value, f.status = None, "MISSING"
        else:
            typed = typed_value(name, str(value), et)
            if typed is None:
                raise CorrectionError(f"Value '{value}' is not a valid {name}")
            f.value, f.raw_text, f.status = to_jsonable(typed), str(value), "EXTRACTED"
            f.confidence.investigation = 1.0
            f.confidence.evidence = max(f.confidence.evidence or 0.0, 1.0)
        f.annotations.append(Annotation(author=f"human:{c.get('by', 'reviewer')}", verdict="CORRECTED",
                                        text=f"{old!r} → {f.value!r}. {c.get('justification', '')}".strip()))
    ctx = RuleContext(fields=rec.fields, event_type=et, golden=golden, policy=policy, full_text=full_text,
                      declared_type=rec.classification.declared_type_in_title)
    golden_v, rules = run_all(ctx)
    fuse(rec.fields, rules + golden_v.checks, policy)
    rec.validation = Validation(golden_record=golden_v, rules=rules)
    doc_conf = document_confidence(rec.fields, rec.classification.confidence)
    rec.routing = decide(rec.fields, rules, golden_v, rec.classification, rec.investigation.model_copy(update={"error": None}),
                         doc_conf, policy)
    rec.audit.warnings.append(f"Revalidated after {len(corrections)} human correction(s)")
    return rec
