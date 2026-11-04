from pathlib import Path

import pytest

from core.golden import load_golden, parse_golden_csv
from core.models import FieldResult
from core.policy import load_policy
from core.rules.engine import RuleContext, body_date_mentions, cnpj_valid, isin_valid, run_all

ROOT = Path(__file__).resolve().parents[2]
GOLDEN = load_golden(ROOT / "golden_records" / "golden records.csv")


def fields(**kv) -> dict[str, FieldResult]:
    out = {}
    for k, v in kv.items():
        out[k] = FieldResult(value=v, status="EXTRACTED", required=True)
    return out


def ctx(event_type="JCP", profile="case", text="", **kv):
    return RuleContext(fields=fields(**kv), event_type=event_type, golden=GOLDEN, policy=load_policy(profile),
                       full_text=text)


def results(c):
    golden, rules = run_all(c)
    return {(r.rule_id, tuple(r.fields)): r for r in golden.checks + rules}, golden


def by_id(res, rid):
    return [r for (i, _), r in res.items() if i == rid]


def test_golden_csv_is_valid():
    assert GOLDEN.errors == []
    assert len(GOLDEN.records) == 12


def test_golden_csv_validation_reports_errors():
    gs = parse_golden_csv(b"emissor,cnpj,isin,ticker,classe,status\nX,1,BAD,tt,ON,ativo\n")
    assert any("ISIN" in e for e in gs.errors) and any("ticker" in e for e in gs.errors)


def test_jcp_net_gross_pass_and_fail():
    ok, _ = results(ctx(gross_amount_per_share="0.1738420000", net_amount_per_share="0.1434196500",
                        withholding_tax_rate="0.175", isin="BRBMRDACNPR7", ticker="BMRD4"))
    assert by_id(ok, "AM-001")[0].result == "PASS"
    bad, _ = results(ctx(gross_amount_per_share="0.1738420000", net_amount_per_share="0.1434196600",
                         withholding_tax_rate="0.175"))
    assert by_id(bad, "AM-001")[0].result == "FAIL"


def test_payment_before_ex_date_fails_dt004():
    res, _ = results(ctx(event_type="DIVIDENDO", record_date="2026-07-15", ex_date="2026-07-16",
                         payment_date="2026-07-10", approval_date="2026-06-01"))
    assert by_id(res, "DT-004")[0].result == "FAIL"
    assert by_id(res, "DT-004")[0].severity == "BLOCKING"


def test_ex_date_next_trading_day():
    res, _ = results(ctx(event_type="DIVIDENDO", record_date="2026-06-12", ex_date="2026-06-15"))  # Fri → Mon
    assert by_id(res, "DT-003")[0].result == "PASS"
    res, _ = results(ctx(event_type="DIVIDENDO", record_date="2026-06-03", ex_date="2026-06-04"))  # Corpus Christi
    assert by_id(res, "DT-003")[0].result == "WARN"


def test_approval_on_holiday_is_minor_warning():
    res, _ = results(ctx(event_type="BONIFICACAO", approval_date="2026-06-04", record_date="2026-06-18"))
    r = by_id(res, "DT-006")[0]
    assert r.result == "WARN" and r.severity == "MINOR" and "Corpus Christi" in r.details


def test_issuer_not_in_golden_records():
    res, golden = results(ctx(event_type="BONIFICACAO", isin="BRCNHZACNOR5", ticker="CNHZ3",
                              issuer_name="Construtora Horizonte S.A."))
    assert golden.status == "NOT_FOUND"
    assert by_id(res, "GR-001")[0].result == "FAIL"


def test_golden_match_and_mismatch():
    _, golden = results(ctx(isin="BRBMRDACNPR7", ticker="BMRD4", share_class="PN"))
    assert golden.status == "MATCH"
    _, golden = results(ctx(isin="BRBMRDACNPR7", ticker="BMRD3"))
    assert golden.status == "PARTIAL"


@pytest.mark.parametrize("profile,severity", [("case", "MINOR"), ("production", "BLOCKING")])
def test_isin_check_digit_severity_by_profile(profile, severity):
    res, _ = results(ctx(profile=profile, isin="BRTIETACNOR3"))
    r = by_id(res, "ID-002")[0]
    assert r.result == "FAIL" and r.severity == severity


def test_checksums():
    assert isin_valid("BRPETRACNPR6") and not isin_valid("BRTIETACNOR3")
    assert cnpj_valid("33.000.167/0001-01") and not cnpj_valid("12.345.678/0001-90")


def test_ratio_direction():
    res, _ = results(ctx(event_type="GRUPAMENTO", ratio={"from": 10, "to": 1}))
    assert by_id(res, "RT-001")[0].result == "PASS"
    res, _ = results(ctx(event_type="GRUPAMENTO", ratio={"from": 1, "to": 10}))
    assert by_id(res, "RT-001")[0].result == "FAIL"


def test_body_date_mentions():
    text = ("Farão jus ao provento os acionistas inscritos nos registros da Companhia ao final do dia 15 de julho de "
            "2026 (“data com”). As ações serão negociadas “ex-dividendos” a partir de 16 de julho de 2026.")
    m = body_date_mentions(text)
    assert [str(d) for d in m["record_date"]] == ["2026-07-15"]
    assert [str(d) for d in m["ex_date"]] == ["2026-07-16"]
