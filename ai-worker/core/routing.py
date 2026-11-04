"""Uncertainty routing (planning/02 §5): when to investigate, and the final decision with machine reasons."""

from __future__ import annotations

from .models import Classification, FieldResult, GoldenValidation, Investigation, ReviewReason, RuleResult, Routing
from .policy import Policy

TAX_RELEVANT = {"event_type", "gross_amount_per_share", "net_amount_per_share", "withholding_tax_rate", "ratio"}


def investigation_triggers(fields: dict[str, FieldResult], rules: list[RuleResult], golden: GoldenValidation,
                           cls: Classification, is_ocr: bool, policy: Policy) -> list[str]:
    reasons: list[str] = []
    on = set(policy.investigate_on)
    if "low_confidence" in on:
        for n, f in fields.items():
            if f.required and f.status in ("EXTRACTED", "INFERRED") and f.confidence.final < policy.field_accept:
                reasons.append(f"LOW_CONFIDENCE:{n} ({f.confidence.final:.2f})")
            if f.required and f.status in ("ILLEGIBLE", "MISSING"):
                reasons.append(f"{f.status}:{n}")
        if cls.confidence < policy.classification_accept:
            reasons.append(f"CLASSIFICATION_LOW_CONFIDENCE ({cls.confidence:.2f})")
    if "rule_issue" in on:
        for r in rules:
            if r.result in ("FAIL", "WARN") and r.severity != "MINOR":
                reasons.append(f"RULE_{r.result}:{r.rule_id}")
    if "classification_conflict" in on and cls.conflict:
        reasons.append(f"CLASSIFICATION_CONFLICT (title {cls.declared_type_in_title} vs body {cls.event_type})")
    if "ocr_document" in on and is_ocr:
        reasons.append("OCR_DOCUMENT")
    if "golden_mismatch" in on and golden.status != "MATCH":
        reasons.append(f"GOLDEN_{golden.status}")
    return list(dict.fromkeys(reasons))


def decide(fields: dict[str, FieldResult], rules: list[RuleResult], golden: GoldenValidation, cls: Classification,
           investigation: Investigation, doc_conf: float, policy: Policy) -> Routing:
    reasons: list[ReviewReason] = []
    notes: list[str] = []

    if cls.event_type == "NAO_EVENTO":
        reasons.append(ReviewReason(code="NOT_A_CORPORATE_ACTION", priority="LOW",
                                    message="Document does not look like a corporate-action notice; triage required"))
    if cls.multi_event_suspected:
        reasons.append(ReviewReason(code="MULTI_EVENT_SUSPECTED", priority="MEDIUM",
                                    message="Notice seems to announce more than one event; split must be confirmed"))
    for r in golden.checks + rules:
        if r.rule_id == "CL-002":
            continue  # conflict is resolved via classification confidence after investigation
        if r.result == "FAIL" and r.severity == "BLOCKING":
            reasons.append(ReviewReason(code=r.rule_id, field=r.fields[0] if r.fields else None, priority="HIGH",
                                        message=f"{r.description}: {r.details}"))
        elif r.result in ("FAIL", "WARN") and r.severity == "MAJOR":
            reasons.append(ReviewReason(code=r.rule_id, field=r.fields[0] if r.fields else None,
                                        priority="HIGH" if set(r.fields) & TAX_RELEVANT else "MEDIUM",
                                        message=f"{r.description}: {r.details}"))
        elif r.result in ("FAIL", "WARN") and r.severity == "MINOR":
            notes.append(f"{r.rule_id} {r.description}: {r.details}")
    for n, f in fields.items():
        if not f.required:
            if f.status in ("EXTRACTED", "INFERRED") and f.confidence.final < policy.field_accept:
                notes.append(f"Optional field {n} has low confidence ({f.confidence.final:.2f})")
            continue
        if f.status == "DECLARED_PENDING":
            if not any(r.field == n for r in reasons):
                reasons.append(ReviewReason(code="PENDING_REQUIRED", field=n, priority="MEDIUM",
                                            message=f"{n} explicitly pending in the notice; await complementary notice"))
        elif f.needs_review and not any(r.field == n for r in reasons):
            reasons.append(ReviewReason(code="LOW_CONFIDENCE" if f.status in ("EXTRACTED", "INFERRED") else f.status,
                                        field=n, priority="HIGH" if n in TAX_RELEVANT else "MEDIUM",
                                        message=f.review_reason or f"{n} needs review"))
    if cls.confidence < policy.classification_accept:
        reasons.append(ReviewReason(code="CLASSIFICATION_LOW_CONFIDENCE", field="event_type", priority="HIGH",
                                    message=f"Event type {cls.event_type} confidence {cls.confidence:.2f} < "
                                            f"{policy.classification_accept} (tax treatment depends on it)"))
    elif cls.conflict:
        notes.append(f"Title declares {cls.declared_type_in_title} but body is {cls.event_type}; classified by body "
                     f"(confidence {cls.confidence:.2f})")
    if investigation.triggered and investigation.error:
        reasons.append(ReviewReason(code="INVESTIGATION_UNAVAILABLE", priority="MEDIUM",
                                    message=f"Copilot investigation could not run: {investigation.error}"))

    if reasons:
        order = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}
        reasons.sort(key=lambda r: order[r.priority])
        decision, priority = "HUMAN_REVIEW", reasons[0].priority
    elif investigation.triggered:
        decision, priority = "APPROVED_WITH_NOTES", None
    else:
        decision, priority = "AUTO_APPROVED", None

    return Routing(decision=decision, priority=priority, reasons=reasons, notes=notes,
                   justification=_justify(decision, reasons, notes, investigation, doc_conf, policy),
                   document_confidence=doc_conf)


def _justify(decision: str, reasons: list[ReviewReason], notes: list[str], inv: Investigation, doc_conf: float,
             policy: Policy) -> str:
    if decision == "AUTO_APPROVED":
        s = (f"All required fields ≥ {policy.field_accept} (document confidence {doc_conf:.2f}), grounded in the source, "
             f"golden record matched and no blocking/major rule issues.")
    elif decision == "APPROVED_WITH_NOTES":
        s = (f"Initial uncertainty ({'; '.join(inv.trigger_reasons)}) was resolved by the investigation with verified "
             f"evidence; document confidence {doc_conf:.2f} ≥ {policy.field_accept}.")
    else:
        s = "Human review required: " + " | ".join(f"[{r.priority}] {r.code}{'(' + r.field + ')' if r.field else ''}: {r.message}"
                                                   for r in reasons)
    if notes:
        s += " Notes: " + " | ".join(notes)
    if inv.summary:
        s += f" Investigator summary: {inv.summary}"
    return s
