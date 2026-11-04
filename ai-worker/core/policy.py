from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any

import yaml

POLICY_PATH = Path(__file__).resolve().parent.parent / "config" / "policy.yaml"


@dataclass
class Policy:
    profile: str
    field_accept: float
    classification_accept: float
    ocr_min_line: float
    fuzzy_name_match: float
    cap_rule_fail: float
    cap_rule_warn: float
    cap_ungrounded: float
    cross_bonus: float
    amount_sanity_cap: Decimal
    severity_overrides: dict[str, str] = field(default_factory=dict)
    investigate_on: list[str] = field(default_factory=list)
    jcp_irrf_rate: Decimal = Decimal("0.175")
    raw: dict[str, Any] = field(default_factory=dict)


@lru_cache(maxsize=8)
def load_policy(profile: str | None = None, path: str | None = None) -> Policy:
    data = yaml.safe_load(Path(path or POLICY_PATH).read_text(encoding="utf-8"))
    name = profile or data.get("default_profile", "case")
    p = data["profiles"][name]
    t, c = p["thresholds"], p["caps"]
    return Policy(
        profile=name,
        field_accept=float(t["field_accept"]),
        classification_accept=float(t["classification_accept"]),
        ocr_min_line=float(t["ocr_min_line"]),
        fuzzy_name_match=float(t["fuzzy_name_match"]),
        cap_rule_fail=float(c["rule_fail"]),
        cap_rule_warn=float(c["rule_warn"]),
        cap_ungrounded=float(c["ungrounded"]),
        cross_bonus=float(p.get("cross_bonus", 0.05)),
        amount_sanity_cap=Decimal(str(p.get("amount_sanity_cap_brl", 100))),
        severity_overrides=dict(p.get("severity_overrides") or {}),
        investigate_on=list(p.get("investigate_on") or []),
        jcp_irrf_rate=Decimal(str(data.get("tax", {}).get("jcp_irrf_rate", "0.175"))),
        raw=data,
    )
