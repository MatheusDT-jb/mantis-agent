"""Deterministic validation rules. Pure functions over the extracted fields; also exposed as agent tools.

Rule IDs follow planning/02-domain-and-output-spec.md §3.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Any

from ..calendar_b3 import describe, holiday_name, is_business_day, next_trading_day
from ..fields import CASH_EVENTS, REQUIRED
from ..golden import GoldenSet, name_similarity
from ..models import FieldResult, GoldenValidation, RuleResult
from ..normalize import find_all_dates, norm_text, share_class_from_ticker
from ..policy import Policy

DESCRIPTIONS = {
    "GR-001": "Issuer found in golden records",
    "GR-002": "ISIN matches golden record",
    "GR-003": "Ticker matches golden record",
    "GR-004": "CNPJ matches golden record",
    "GR-005": "Share class matches golden record",
    "GR-006": "Golden record status is active",
    "GR-007": "Issuer name similar to golden record",
    "ID-001": "CNPJ check digits valid",
    "ID-002": "ISIN check digit (ISO 6166) valid",
    "ID-003": "ISIN issuer code consistent with ticker root",
    "ID-004": "Share class consistent with ticker suffix (3=ON, 4=PN, 11=UNIT)",
    "DT-001": "approval_date ≤ record_date",
    "DT-002": "record_date < ex_date",
    "DT-003": "ex_date is the next B3 trading day after record_date",
    "DT-004": "payment_date ≥ ex_date",
    "DT-005": "payment_date present for cash events",
    "DT-006": "approval_date on a business day",
    "DT-007": "notice_date ≥ approval_date",
    "DT-008": "Dates in body text agree with extracted dates",
    "DT-009": "Adjusted trading/fraction window starts on the next trading day after record_date",
    "AM-001": "JCP: net = gross × (1 − IRRF rate)",
    "AM-002": "JCP: IRRF rate is 17.5% (2026+ legislation)",
    "AM-003": "Dividend: no fixed per-share net (holder-dependent IRRF since 2026)",
    "AM-004": "Amount per share within sanity range",
    "RT-001": "Ratio direction consistent with event type",
    "RT-002": "Bonus percentage = new / held × 100",
    "CY-001": "Currency is BRL",
    "CL-001": "JCP has a JCP legal/tax marker in the text",
    "CL-002": "Title-declared type equals body-classified type",
    "CL-003": "Type-required fields present",
}

DEFAULT_SEVERITY = {
    "GR-001": "BLOCKING", "GR-002": "BLOCKING", "GR-003": "BLOCKING", "GR-004": "MAJOR", "GR-005": "MAJOR",
    "GR-006": "MAJOR", "GR-007": "MINOR", "ID-001": "MAJOR", "ID-002": "BLOCKING", "ID-003": "MINOR", "ID-004": "MAJOR",
    "DT-001": "BLOCKING", "DT-002": "BLOCKING", "DT-003": "MAJOR", "DT-004": "BLOCKING", "DT-005": "BLOCKING",
    "DT-006": "MINOR", "DT-007": "MINOR", "DT-008": "MAJOR", "DT-009": "MAJOR", "AM-001": "BLOCKING",
    "AM-002": "MAJOR", "AM-003": "MINOR", "AM-004": "MAJOR", "RT-001": "BLOCKING", "RT-002": "MAJOR",
    "CY-001": "MAJOR", "CL-001": "MAJOR", "CL-002": "MAJOR", "CL-003": "BLOCKING",
}


@dataclass
class RuleContext:
    fields: dict[str, FieldResult]
    event_type: str
    golden: GoldenSet
    policy: Policy
    full_text: str = ""
    declared_type: str | None = None

    def v(self, name: str) -> Any:
        f = self.fields.get(name)
        return f.value if f and f.status in ("EXTRACTED", "INFERRED") else None

    def d(self, name: str) -> date | None:
        v = self.v(name)
        try:
            return date.fromisoformat(v) if isinstance(v, str) else None
        except ValueError:
            return None

    def dec(self, name: str) -> Decimal | None:
        v = self.v(name)
        try:
            return Decimal(str(v)) if v is not None else None
        except Exception:  # noqa: BLE001
            return None


def _r(ctx: RuleContext, rid: str, result: str, fields: list[str], details: str) -> RuleResult:
    sev = ctx.policy.severity_overrides.get(rid, DEFAULT_SEVERITY[rid])
    return RuleResult(rule_id=rid, description=DESCRIPTIONS[rid], result=result, severity=sev, fields=fields,
                      details=details)


def _skip(ctx: RuleContext, rid: str, fields: list[str], why: str) -> RuleResult:
    return _r(ctx, rid, "SKIPPED", fields, why)


# ------------------------------------------------------------------ golden records

def golden_rules(ctx: RuleContext) -> GoldenValidation:
    isin, ticker, cnpj, name = ctx.v("isin"), ctx.v("ticker"), ctx.v("issuer_cnpj"), ctx.v("issuer_name")
    rec, by, score = ctx.golden.lookup(isin=isin, ticker=ticker, cnpj=cnpj, name=name,
                                       fuzzy_threshold=ctx.policy.fuzzy_name_match)
    checks: list[RuleResult] = []
    if rec is None:
        near = ctx.golden.search(name or isin or ticker or "", limit=1)
        hint = f"; closest: {near[0][0]['emissor']} ({near[0][1]:.2f})" if near else ""
        checks.append(_r(ctx, "GR-001", "FAIL", ["issuer_name", "isin", "ticker"],
                         f"No golden record for ISIN={isin}, ticker={ticker}, CNPJ={cnpj}, name='{name}'{hint}"))
        return GoldenValidation(status="NOT_FOUND", checks=checks)
    checks.append(_r(ctx, "GR-001", "PASS", ["issuer_name", "isin", "ticker"], f"Matched by {by} (score {score})"))

    def cmp(rid: str, field: str, actual: Any, expected: str) -> None:
        if actual is None:
            checks.append(_skip(ctx, rid, [field], f"{field} not extracted; golden={expected}"))
        elif str(actual).upper() == expected.upper():
            checks.append(_r(ctx, rid, "PASS", [field], f"{actual} == {expected}"))
        else:
            checks.append(_r(ctx, rid, "FAIL", [field], f"document={actual} vs golden={expected}"))

    cmp("GR-002", "isin", isin, rec["isin"])
    cmp("GR-003", "ticker", ticker, rec["ticker"])
    cmp("GR-004", "issuer_cnpj", cnpj, rec["cnpj"])
    cmp("GR-005", "share_class", ctx.v("share_class"), rec["classe"])
    checks.append(_r(ctx, "GR-006", "PASS" if rec.get("status", "").lower() == "ativo" else "FAIL", ["isin"],
                     f"golden status = {rec.get('status')}"))
    if name:
        sim = name_similarity(name, rec["emissor"])
        checks.append(_r(ctx, "GR-007", "PASS" if sim >= ctx.policy.fuzzy_name_match else "WARN", ["issuer_name"],
                         f"similarity {sim:.2f} between '{name}' and '{rec['emissor']}'"))
    failed = [c for c in checks if c.result == "FAIL"]
    status = "MATCH" if not failed else "PARTIAL"
    return GoldenValidation(status=status, matched_by=by, record=rec, checks=checks)


# ------------------------------------------------------------------ identifiers

def cnpj_valid(cnpj: str) -> bool:
    d = [int(c) for c in re.sub(r"\D", "", cnpj)]
    if len(d) != 14 or len(set(d)) == 1:
        return False
    w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    w2 = [6] + w1
    s1 = sum(a * b for a, b in zip(d[:12], w1)) % 11
    c1 = 0 if s1 < 2 else 11 - s1
    s2 = sum(a * b for a, b in zip(d[:13], w2)) % 11
    c2 = 0 if s2 < 2 else 11 - s2
    return d[12] == c1 and d[13] == c2


def isin_valid(isin: str) -> bool:
    if not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}\d", isin or ""):
        return False
    digits = "".join(str(int(c, 36)) for c in isin[:11])
    total, dbl = 0, True
    for ch in reversed(digits):
        n = int(ch) * (2 if dbl else 1)
        total += n - 9 if n > 9 else n
        dbl = not dbl
    return (10 - total % 10) % 10 == int(isin[11])


def identifier_rules(ctx: RuleContext) -> list[RuleResult]:
    out = []
    cnpj = ctx.v("issuer_cnpj")
    out.append(_r(ctx, "ID-001", "PASS" if cnpj_valid(cnpj) else "FAIL", ["issuer_cnpj"],
                  f"CNPJ {cnpj} check digits {'valid' if cnpj_valid(cnpj) else 'INVALID'}") if cnpj
               else _skip(ctx, "ID-001", ["issuer_cnpj"], "CNPJ not extracted"))
    isin = ctx.v("isin")
    if isin:
        ok = isin_valid(isin)
        out.append(_r(ctx, "ID-002", "PASS" if ok else "FAIL", ["isin"],
                      f"ISIN {isin} check digit {'valid' if ok else 'INVALID (expected for the synthetic batch)'}"))
    else:
        out.append(_skip(ctx, "ID-002", ["isin"], "ISIN not extracted"))
    ticker = ctx.v("ticker")
    if isin and ticker:
        ok = isin[2:6] == ticker[:4]
        out.append(_r(ctx, "ID-003", "PASS" if ok else "WARN", ["isin", "ticker"],
                      f"ISIN issuer code {isin[2:6]} vs ticker root {ticker[:4]}"))
        cls = share_class_from_ticker(ticker)
        sc = ctx.v("share_class")
        if cls and sc:
            out.append(_r(ctx, "ID-004", "PASS" if cls == sc else "WARN", ["share_class", "ticker"],
                          f"Ticker suffix implies {cls}; document class is {sc}"))
    return out


# ------------------------------------------------------------------ dates

_DATE_KW = {
    "approval_date": r"reuniao realizada em|reuniao de|realizada em|assembleia geral extraordinaria de|assembleia geral ordinaria de",
    "record_date": r"data com|data-base|posicao acionaria|final do dia|final do pregao|inscritos nos registros|detentores",
    "ex_date": r"a partir de|ex-[a-z]+",
    "payment_date": r"pagamento em|pagos em|pago em|data de pagamento|creditados em|credito em",
}
_LONG_DATE = re.compile(r"\b(\d{1,2})(?:º|o)?\s+de\s+([a-zç]+)\s+de\s+(\d{4})\b")


def body_date_mentions(text: str) -> dict[str, set[date]]:
    """Assign every long-form date in prose to the field whose keyword is closest before it (≤ 80 chars)."""
    t = norm_text(text)
    out: dict[str, set[date]] = {k: set() for k in _DATE_KW}
    for m in _LONG_DATE.finditer(t):
        d = next((x for x, _, _ in find_all_dates(m[0])), None)
        if d is None:
            continue
        window = t[max(0, m.start() - 80):m.start()]
        best, best_pos = None, -1
        for fld, pat in _DATE_KW.items():
            for km in re.finditer(pat, window):
                if km.end() > best_pos:
                    best, best_pos = fld, km.end()
        if best:
            out[best].add(d)
    return out


def date_rules(ctx: RuleContext) -> list[RuleResult]:
    out: list[RuleResult] = []
    ap, rd, ex, pay, nd = (ctx.d(n) for n in ("approval_date", "record_date", "ex_date", "payment_date", "notice_date"))
    cash = ctx.event_type in CASH_EVENTS

    def chk(rid: str, cond_inputs: list, ok: bool | None, fields: list[str], detail: str) -> None:
        if any(x is None for x in cond_inputs):
            out.append(_skip(ctx, rid, fields, "Missing input: " + ", ".join(f for f, x in zip(fields, cond_inputs) if x is None)))
        else:
            out.append(_r(ctx, rid, "PASS" if ok else "FAIL", fields, detail))

    chk("DT-001", [ap, rd], ap <= rd if ap and rd else None, ["approval_date", "record_date"],
        f"approval {ap} ≤ record {rd}")
    if ctx.event_type not in ("GRUPAMENTO", "DESDOBRAMENTO") or ex:
        chk("DT-002", [rd, ex], rd < ex if rd and ex else None, ["record_date", "ex_date"], f"record {rd} < ex {ex}")
        if rd and ex:
            exp = next_trading_day(rd)
            out.append(_r(ctx, "DT-003", "PASS" if ex == exp else "WARN", ["record_date", "ex_date"],
                          f"next trading day after {describe(rd)} is {describe(exp)}; ex_date = {describe(ex)}"))
        else:
            out.append(_skip(ctx, "DT-003", ["record_date", "ex_date"], "record_date or ex_date missing"))
    if cash:
        pf = ctx.fields.get("payment_date")
        if pf and pf.status == "DECLARED_PENDING":
            out.append(_r(ctx, "DT-005", "WARN", ["payment_date"],
                          f"Payment date explicitly pending in the notice: '{pf.evidence[0].quote if pf.evidence else pf.raw_text}'")
                       .model_copy(update={"severity": "MAJOR"}))
        elif pay is None:
            out.append(_r(ctx, "DT-005", "FAIL", ["payment_date"], "Payment date not found or illegible"))
        else:
            out.append(_r(ctx, "DT-005", "PASS", ["payment_date"], f"payment_date = {pay}"))
        chk("DT-004", [ex, pay], pay >= ex if ex and pay else None, ["payment_date", "ex_date"],
            f"payment {pay} {'≥' if (pay and ex and pay >= ex) else '<'} ex {ex}")
    if ap:
        ok = is_business_day(ap)
        out.append(_r(ctx, "DT-006", "PASS" if ok else "WARN", ["approval_date"],
                      f"approval_date {describe(ap)}" + ("" if ok else " is not a B3 business day")))
    if nd and ap:
        out.append(_r(ctx, "DT-007", "PASS" if nd >= ap else "WARN", ["notice_date", "approval_date"],
                      f"notice {nd} vs approval {ap}"))
    mentions = body_date_mentions(ctx.full_text)
    for fld in ("approval_date", "record_date", "ex_date", "payment_date"):
        val = ctx.d(fld)
        if fld == "ex_date" and ctx.event_type in ("GRUPAMENTO", "DESDOBRAMENTO"):
            continue
        if val is None:
            continue
        cands = mentions.get(fld) or set()
        if not cands:
            continue
        if val in cands:
            out.append(_r(ctx, "DT-008", "PASS", [fld], f"{fld} {val} confirmed by body text"))
        else:
            out.append(_r(ctx, "DT-008", "FAIL", [fld],
                          f"{fld} extracted {val} but body text states {sorted(str(c) for c in cands)}"))
    if ctx.event_type in ("GRUPAMENTO", "DESDOBRAMENTO") and rd:
        exp = next_trading_day(rd)
        ft = ctx.d("first_trading_date_adjusted")
        per = ctx.v("fraction_adjustment_period")
        if ft:
            out.append(_r(ctx, "DT-009", "PASS" if ft == exp else "WARN", ["first_trading_date_adjusted"],
                          f"first adjusted trading day {describe(ft)}; expected {describe(exp)}"))
        if isinstance(per, dict) and per.get("start"):
            st = date.fromisoformat(per["start"])
            out.append(_r(ctx, "DT-009", "PASS" if st == (ft or exp) else "WARN", ["fraction_adjustment_period"],
                          f"fraction window starts {st}; first adjusted trading day {ft or exp}"))
    return out


# ------------------------------------------------------------------ amounts, ratios, currency

Q10 = Decimal("0.0000000001")


def amount_rules(ctx: RuleContext) -> list[RuleResult]:
    out: list[RuleResult] = []
    et = ctx.event_type
    gross, net, rate = ctx.dec("gross_amount_per_share"), ctx.dec("net_amount_per_share"), ctx.dec("withholding_tax_rate")
    if et == "JCP":
        if gross is not None and net is not None and rate is not None:
            exp = (gross * (Decimal(1) - rate)).quantize(Q10, rounding=ROUND_HALF_EVEN)
            ok = abs(exp - net) <= Decimal("0.000000001")
            out.append(_r(ctx, "AM-001", "PASS" if ok else "FAIL",
                          ["gross_amount_per_share", "net_amount_per_share", "withholding_tax_rate"],
                          f"{gross} × (1 − {rate}) = {exp} {'==' if ok else '!='} net {net}"))
        else:
            out.append(_skip(ctx, "AM-001", ["gross_amount_per_share", "net_amount_per_share", "withholding_tax_rate"],
                             "gross, net or rate missing"))
        if rate is not None:
            ok = rate == ctx.policy.jcp_irrf_rate
            out.append(_r(ctx, "AM-002", "PASS" if ok else "WARN", ["withholding_tax_rate"],
                          f"rate {rate} vs expected {ctx.policy.jcp_irrf_rate}"))
    if et == "DIVIDENDO":
        if net is not None:
            out.append(_r(ctx, "AM-003", "WARN", ["net_amount_per_share"],
                          f"Notice states a per-share net ({net}); since 2026 IRRF on dividends is holder-dependent"))
        else:
            out.append(_r(ctx, "AM-003", "PASS", ["net_amount_per_share"], "No per-share net stated (correct for 2026+ dividends)"))
    for fld in ("gross_amount_per_share", "net_amount_per_share", "cost_basis_per_share"):
        v = ctx.dec(fld)
        if v is not None:
            ok = Decimal(0) < v <= ctx.policy.amount_sanity_cap
            out.append(_r(ctx, "AM-004", "PASS" if ok else "FAIL", [fld],
                          f"{fld} = {v} within (0, {ctx.policy.amount_sanity_cap}]" if ok else f"{fld} = {v} out of range"))
    ratio = ctx.v("ratio")
    if et in ("GRUPAMENTO", "DESDOBRAMENTO"):
        if isinstance(ratio, dict) and "from" in ratio:
            ok = ratio["from"] > ratio["to"] if et == "GRUPAMENTO" else ratio["from"] < ratio["to"]
            out.append(_r(ctx, "RT-001", "PASS" if ok else "FAIL", ["ratio"],
                          f"{et}: {ratio['from']} → {ratio['to']}"))
        else:
            out.append(_skip(ctx, "RT-001", ["ratio"], "ratio missing"))
    if et == "BONIFICACAO" and isinstance(ratio, dict) and "new" in ratio:
        raw = (ctx.fields["ratio"].raw_text or "") + " " + " ".join(e.quote for e in ctx.fields["ratio"].evidence)
        m = re.search(r"(\d+(?:[.,]\d+)?)\s*%", raw)
        if m:
            pct = Decimal(m[1].replace(",", "."))
            exp = (Decimal(ratio["new"]) / Decimal(ratio["held"]) * 100).quantize(Decimal("0.01"))
            out.append(_r(ctx, "RT-002", "PASS" if pct == exp else "FAIL", ["ratio"],
                          f"{ratio['new']}/{ratio['held']} = {exp}% vs stated {pct}%"))
    cur = ctx.v("currency")
    if cur:
        out.append(_r(ctx, "CY-001", "PASS" if cur == "BRL" else "WARN", ["currency"], f"currency {cur}"))
    return out


# ------------------------------------------------------------------ classification

def classification_rules(ctx: RuleContext) -> list[RuleResult]:
    out: list[RuleResult] = []
    t = norm_text(ctx.full_text)
    if ctx.event_type == "JCP" and t:
        ok = bool(re.search(r"capital proprio|9\.249|tjlp|\bjcp\b", t))
        out.append(_r(ctx, "CL-001", "PASS" if ok else "FAIL", ["event_type"],
                      "JCP marker found in text" if ok else "No JCP legal/tax marker in text"))
    if ctx.declared_type:
        ok = ctx.declared_type == ctx.event_type
        out.append(_r(ctx, "CL-002", "PASS" if ok else "WARN", ["event_type"],
                      f"title declares {ctx.declared_type}; body classified as {ctx.event_type}"))
    for fld in REQUIRED.get(ctx.event_type, []):
        f = ctx.fields.get(fld)
        if f is None or f.status in ("MISSING", "ILLEGIBLE"):
            if fld == "payment_date" and ctx.event_type in CASH_EVENTS:
                continue  # reported by DT-005
            out.append(_r(ctx, "CL-003", "FAIL", [fld], f"Required field {fld} is {f.status if f else 'MISSING'}"))
    return out


def run_all(ctx: RuleContext) -> tuple[GoldenValidation, list[RuleResult]]:
    golden = golden_rules(ctx)
    rules = identifier_rules(ctx) + date_rules(ctx) + amount_rules(ctx) + classification_rules(ctx)
    return golden, rules


def holiday_note(d: date) -> str | None:
    return holiday_name(d)
