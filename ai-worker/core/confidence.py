"""Per-field confidence fusion (planning/02 §4).

c_field = min(cap_rules, c_llm × c_evidence × c_ocr) + c_cross   (clamped to [0, 1])
An investigation verdict with re-verified evidence may replace c_llm × c_evidence (never above the rule cap).
"""

from __future__ import annotations

from .models import FieldResult, RuleResult
from .policy import Policy

CORROBORATION = {
    "AM-001": ["gross_amount_per_share", "net_amount_per_share", "withholding_tax_rate"],
    "DT-003": ["record_date", "ex_date"],
    "DT-008": None,  # the rule's own fields
    "GR-002": ["isin"],
    "GR-003": ["ticker"],
    "GR-004": ["issuer_cnpj"],
    "GR-005": ["share_class"],
    "ID-004": ["share_class"],
    "GR-007": ["issuer_name"],
    "DT-009": None,
    "RT-002": ["ratio"],
}
INFERRED_BASE = 0.97
RECORD_LEVEL_RULES = {"GR-001", "GR-006"}  # reference-data issues: don't lower the extraction confidence of fields


def rule_cap(field: str, rules: list[RuleResult], policy: Policy) -> tuple[float, list[str]]:
    cap, applied = 1.0, []
    for r in rules:
        if field not in r.fields or r.result == "SKIPPED":
            continue
        applied.append(r.rule_id)
        if r.severity == "MINOR" or r.rule_id in RECORD_LEVEL_RULES:
            continue
        if r.result == "FAIL":
            cap = min(cap, policy.cap_rule_fail)
        elif r.result == "WARN":
            cap = min(cap, policy.cap_rule_warn)
    return cap, sorted(set(applied))


def cross_bonus(field: str, rules: list[RuleResult], policy: Policy) -> float:
    for r in rules:
        if r.result != "PASS" or r.rule_id not in CORROBORATION:
            continue
        targets = CORROBORATION[r.rule_id] or r.fields
        if field in targets:
            return policy.cross_bonus
    return 0.0


def fuse(fields: dict[str, FieldResult], rules: list[RuleResult], policy: Policy) -> None:
    for name, f in fields.items():
        c = f.confidence
        if f.status not in ("EXTRACTED", "INFERRED"):
            c.final = 0.0
            if f.status in ("MISSING", "ILLEGIBLE", "DECLARED_PENDING") and f.required:
                f.needs_review = True
                f.review_reason = f.review_reason or {
                    "MISSING": "Required field not found in the document",
                    "ILLEGIBLE": "Required field present but unreadable",
                    "DECLARED_PENDING": "Notice states the value will be defined later",
                }[f.status]
            continue
        cap, applied = rule_cap(name, rules, policy)
        f.rules_applied = applied
        c.rules = cap
        llm = c.llm if c.llm is not None else INFERRED_BASE
        ev = c.evidence if c.evidence is not None else 0.0
        ocr = c.ocr if c.ocr is not None else 1.0
        if ev == 0.0:
            cap = min(cap, policy.cap_ungrounded)
        base = c.investigation if c.investigation is not None else llm * ev * ocr
        bonus = cross_bonus(name, rules, policy)
        c.cross = round(max(c.cross, bonus) if c.cross >= 0 else c.cross, 4)
        c.final = round(max(0.0, min(1.0, min(cap, base + c.cross))), 4)
        if f.required and c.final < policy.field_accept:
            f.needs_review = True
            weak = []
            if c.llm is not None and c.llm < policy.field_accept:
                weak.append(f"LLM certainty {c.llm:.2f}")
            if ev < 1.0:
                weak.append(f"evidence match {ev:.2f}")
            if c.ocr is not None and c.ocr < policy.ocr_min_line:
                weak.append(f"OCR line confidence {c.ocr:.2f}")
            if cap < 1.0:
                failing = [r.rule_id for r in rules if name in r.fields and r.result in ("FAIL", "WARN") and r.severity != "MINOR"]
                weak.append(f"rule issue {', '.join(failing)}")
            f.review_reason = f"Confidence {c.final:.2f} < {policy.field_accept}: " + ("; ".join(weak) or "low certainty")
        else:
            f.needs_review = False
            if f.status in ("EXTRACTED", "INFERRED"):
                f.review_reason = None


def document_confidence(fields: dict[str, FieldResult], classification_conf: float) -> float:
    req = [f.confidence.final for f in fields.values() if f.required]
    return round(min(req + [classification_conf]) if req else classification_conf, 4)
