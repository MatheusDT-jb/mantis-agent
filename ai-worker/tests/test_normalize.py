from datetime import date
from decimal import Decimal

from core.normalize import (
    is_pending, normalize_cnpj, parse_date, parse_decimal_br, parse_rate, parse_ratio, share_class_from_ticker,
)


def test_dates():
    assert parse_date("12/06/2026") == date(2026, 6, 12)
    assert parse_date("data com 16/06/2026") == date(2026, 6, 16)
    assert parse_date("28 de maio de 2026") == date(2026, 5, 28)
    assert parse_date("1º de janeiro de 2026") == date(2026, 1, 1)
    assert parse_date("São Paulo (SP), 04 de junho de 2026.") == date(2026, 6, 4)
    assert parse_date("31/02/2026") is None


def test_amounts_and_rates():
    assert parse_decimal_br("R$ 0,4275000000") == Decimal("0.4275000000")
    assert parse_decimal_br("R$ 1.234,56") == Decimal("1234.56")
    assert parse_decimal_br("0.4275") == Decimal("0.4275")
    assert parse_rate("17,5%") == Decimal("0.175")
    assert parse_rate("10%") == Decimal("0.10")


def test_ratio():
    assert parse_ratio("10:1 (dez para uma)", "GRUPAMENTO") == {"from": 10, "to": 1}
    assert parse_ratio("10 (dez) ações existentes para 1 (uma) ação", "GRUPAMENTO") == {"from": 10, "to": 1}
    assert parse_ratio("1 ação nova para cada 20 ações (5%)", "BONIFICACAO") == {"new": 1, "held": 20}


def test_identifiers():
    assert normalize_cnpj("12345678000190") == "12.345.678/0001-90"
    assert share_class_from_ticker("TIET3") == "ON"
    assert share_class_from_ticker("BMRD4") == "PN"
    assert share_class_from_ticker("ABCD11") == "UNIT"


def test_pending():
    assert is_pending("A definir (vide aviso complementar)")
    assert not is_pending("03/07/2026")
