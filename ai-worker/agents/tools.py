"""Agent tools. Plain functions over the investigation context, wrapped for the Copilot SDK (and reusable by any
function-calling provider such as Bedrock Converse)."""

from __future__ import annotations

import json
from datetime import date
from decimal import Decimal
from typing import Any

from pydantic import BaseModel, Field

from core.calendar_b3 import describe, is_business_day, next_trading_day
from core.models import ToolCall
from core.normalize import norm_text
from core.rules.engine import RuleContext, amount_rules, cnpj_valid, date_rules, isin_valid
from ports.investigator import InvestigationContext


class SearchParams(BaseModel):
    query: str = Field(description="Words or value to search for (accent/case-insensitive)")
    max_results: int = Field(default=5, description="Maximum matching lines")


class PageParams(BaseModel):
    page: int = Field(default=1, description="1-based page number")


class GoldenParams(BaseModel):
    isin: str | None = None
    ticker: str | None = None
    cnpj: str | None = None
    name: str | None = Field(default=None, description="Issuer name (fuzzy match)")


class DateCheckParams(BaseModel):
    approval_date: str | None = Field(default=None, description="ISO date YYYY-MM-DD")
    record_date: str | None = None
    ex_date: str | None = None
    payment_date: str | None = None


class AmountCheckParams(BaseModel):
    gross_amount_per_share: str | None = Field(default=None, description="Decimal with dot, e.g. 0.1738420000")
    net_amount_per_share: str | None = None
    withholding_tax_rate: str | None = Field(default=None, description="Fraction, e.g. 0.175")


class DayParams(BaseModel):
    date: str = Field(description="ISO date YYYY-MM-DD")


class IdentifierParams(BaseModel):
    kind: str = Field(description="isin | cnpj")
    value: str


def build_tool_functions(ctx: InvestigationContext, log: list[ToolCall]) -> dict[str, tuple[str, type[BaseModel], Any]]:
    doc = ctx.doc

    def rec(tool: str, args: dict, result: Any) -> str:
        out = json.dumps(result, ensure_ascii=False, default=str)
        log.append(ToolCall(tool=tool, args=args, result_summary=out[:300]))
        return out[:6000]

    def search_document(p: SearchParams) -> str:
        q = norm_text(p.query)
        hits = []
        for i, ln in enumerate(doc.lines, start=1):
            if q and q in norm_text(ln.text):
                hits.append({"page": ln.page, "line": i, "text": ln.text, "ocr_confidence": ln.ocr_conf})
        if not hits:
            from rapidfuzz import fuzz

            scored = sorted(((fuzz.partial_ratio(q, norm_text(ln.text)), i, ln) for i, ln in enumerate(doc.lines, 1)),
                            key=lambda x: -x[0])[: p.max_results]
            hits = [{"page": ln.page, "line": i, "text": ln.text, "ocr_confidence": ln.ocr_conf, "fuzzy_score": s}
                    for s, i, ln in scored if s >= 60]
        return rec("search_document", p.model_dump(), hits[: p.max_results])

    def get_page_text(p: PageParams) -> str:
        lines = [{"line": i, "text": ln.text, "ocr_confidence": ln.ocr_conf}
                 for i, ln in enumerate(doc.lines, start=1) if ln.page == p.page]
        return rec("get_page_text", p.model_dump(), lines)

    def lookup_golden_record(p: GoldenParams) -> str:
        r, by, score = ctx.golden.lookup(p.isin, p.ticker, p.cnpj, p.name, ctx.policy.fuzzy_name_match)
        if r:
            return rec("lookup_golden_record", p.model_dump(), {"found": True, "matched_by": by, "score": score, "record": r})
        near = ctx.golden.search(p.name or p.isin or p.ticker or p.cnpj or "", limit=3)
        return rec("lookup_golden_record", p.model_dump(),
                   {"found": False, "closest": [{"record": r, "score": round(s, 3)} for r, s in near]})

    def check_dates(p: DateCheckParams) -> str:
        fields = {k: v.model_copy(deep=True) for k, v in ctx.fields.items()}
        for k, v in p.model_dump().items():
            if v:
                fields[k].value, fields[k].status = v, "EXTRACTED"
        rc = RuleContext(fields=fields, event_type=ctx.event_type, golden=ctx.golden, policy=ctx.policy,
                         full_text=doc.full_text)
        res = [r.model_dump(include={"rule_id", "result", "severity", "details"}) for r in date_rules(rc)]
        return rec("check_dates", p.model_dump(), res)

    def check_amounts(p: AmountCheckParams) -> str:
        fields = {k: v.model_copy(deep=True) for k, v in ctx.fields.items()}
        for k, v in p.model_dump().items():
            if v:
                fields[k].value, fields[k].status = str(Decimal(v)), "EXTRACTED"
        rc = RuleContext(fields=fields, event_type=ctx.event_type, golden=ctx.golden, policy=ctx.policy,
                         full_text=doc.full_text)
        res = [r.model_dump(include={"rule_id", "result", "severity", "details"}) for r in amount_rules(rc)]
        return rec("check_amounts", p.model_dump(), res)

    def trading_calendar(p: DayParams) -> str:
        d = date.fromisoformat(p.date)
        return rec("trading_calendar", p.model_dump(), {"date": describe(d), "is_business_day": is_business_day(d),
                                                         "next_trading_day": describe(next_trading_day(d))})

    def validate_identifier(p: IdentifierParams) -> str:
        ok = isin_valid(p.value.upper()) if p.kind.lower() == "isin" else cnpj_valid(p.value)
        note = " (synthetic batch: ISIN check digits are expected to fail)" if p.kind.lower() == "isin" and not ok else ""
        return rec("validate_identifier", p.model_dump(), {"valid_check_digit": ok, "note": note})

    return {
        "search_document": ("Search the parsed document lines (case/accent-insensitive; fuzzy fallback).", SearchParams, search_document),
        "get_page_text": ("Return all parsed lines of a page with OCR confidence.", PageParams, get_page_text),
        "lookup_golden_record": ("Look up the issuer in the golden records by ISIN, ticker, CNPJ or fuzzy name.", GoldenParams, lookup_golden_record),
        "check_dates": ("Run the deterministic date rules (DT-*) with optional overridden dates.", DateCheckParams, check_dates),
        "check_amounts": ("Run amount rules (AM-*): JCP net = gross × (1 − rate), sanity ranges.", AmountCheckParams, check_amounts),
        "trading_calendar": ("B3 calendar: business-day check and next trading day.", DayParams, trading_calendar),
        "validate_identifier": ("Validate ISIN (ISO 6166) or CNPJ check digits.", IdentifierParams, validate_identifier),
    }
