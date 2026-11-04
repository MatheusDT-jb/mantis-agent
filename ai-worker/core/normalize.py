"""Deterministic pt-BR normalizers. The LLM returns values *as written*; these turn them into typed values."""

from __future__ import annotations

import re
import unicodedata
from datetime import date
from decimal import Decimal, InvalidOperation

MONTHS = {
    "janeiro": 1, "fevereiro": 2, "marco": 3, "abril": 4, "maio": 5, "junho": 6, "julho": 7,
    "agosto": 8, "setembro": 9, "outubro": 10, "novembro": 11, "dezembro": 12,
}
PENDING_MARKERS = ("a definir", "oportunamente", "sera definid", "será definid", "a ser definid", "aviso complementar",
                   "a divulgar", "nao definid", "não definid")

_RE_DMY = re.compile(r"\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b")
_RE_LONG = re.compile(r"\b(\d{1,2})(?:º|o)?\s+de\s+([a-zç]+)\s+de\s+(\d{4})\b")
_RE_ISO = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_RE_NUMBER = re.compile(r"-?\d[\d.,]*")


def strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def norm_text(s: str) -> str:
    """Lowercase, accent-free, single-spaced — used for matching only."""
    s = strip_accents(s).lower()
    s = s.replace("“", '"').replace("”", '"').replace("’", "'")
    return re.sub(r"\s+", " ", s).strip()


def is_pending(raw: str | None) -> bool:
    return bool(raw) and any(m in norm_text(raw) for m in PENDING_MARKERS)


def parse_date(raw: str | None) -> date | None:
    if not raw:
        return None
    t = norm_text(raw)
    for rx, kind in ((_RE_ISO, "iso"), (_RE_DMY, "dmy"), (_RE_LONG, "long")):
        m = rx.search(t)
        if not m:
            continue
        try:
            if kind == "iso":
                return date(int(m[1]), int(m[2]), int(m[3]))
            if kind == "dmy":
                return date(int(m[3]), int(m[2]), int(m[1]))
            month = MONTHS.get(m[2])
            if month:
                return date(int(m[3]), month, int(m[1]))
        except ValueError:
            return None
    return None


def find_all_dates(text: str) -> list[tuple[date, int, int]]:
    """All dates in a text with their (start, end) offsets in the *normalized* text."""
    t = norm_text(text)
    out: list[tuple[date, int, int]] = []
    for rx in (_RE_DMY, _RE_LONG):
        for m in rx.finditer(t):
            d = parse_date(m[0])
            if d:
                out.append((d, m.start(), m.end()))
    return out


def parse_decimal_br(raw: str | None) -> Decimal | None:
    """'R$ 0,4275000000' → Decimal('0.4275000000'); '1.234,56' → 1234.56; '0.4275' → 0.4275."""
    if not raw:
        return None
    s = raw.replace("R$", "").replace("US$", "").replace("\u00a0", " ").strip()
    m = _RE_NUMBER.search(s)
    if not m:
        return None
    num = m[0].rstrip(".,")
    if "," in num:
        num = num.replace(".", "").replace(",", ".")
    elif num.count(".") > 1:
        num = num.replace(".", "")
    elif num.count(".") == 1:
        int_part, frac = num.split(".")
        if len(frac) == 3 and int_part.lstrip("-") not in ("", "0"):
            num = int_part + frac  # pt-BR thousands separator: '1.234'
    try:
        return Decimal(num)
    except InvalidOperation:
        return None


def parse_rate(raw: str | None) -> Decimal | None:
    """'17,5%' → Decimal('0.175'); '0.175' → Decimal('0.175')."""
    d = parse_decimal_br(raw)
    if d is None:
        return None
    if raw and "%" in raw or d > 1:
        d = d / Decimal(100)
    return d


def detect_currency(raw: str | None) -> str | None:
    if not raw:
        return None
    t = raw.upper()
    if "US$" in t or "USD" in t:
        return "USD"
    if "R$" in t or "BRL" in t or "REAL" in t or "REAIS" in t:
        return "BRL"
    if "€" in t or "EUR" in t:
        return "EUR"
    return None


_WORD_NUMS = {"um": 1, "uma": 1, "dois": 2, "duas": 2, "tres": 3, "quatro": 4, "cinco": 5, "seis": 6, "sete": 7,
              "oito": 8, "nove": 9, "dez": 10, "vinte": 20, "cem": 100}


def parse_ratio(raw: str | None, event_type: str | None) -> dict[str, int] | None:
    """Return a typed ratio.

    GRUPAMENTO / DESDOBRAMENTO → {"from": a, "to": b}  ('10:1', '10 ações existentes para 1 ação')
    BONIFICACAO / SUBSCRICAO   → {"new": a, "held": b} ('1 ação nova para cada 20 ações', '5%')
    """
    if not raw:
        return None
    t = norm_text(raw)
    nums = [int(n) for n in re.findall(r"\b\d+\b", re.sub(r"\(.*?\)", " ", t))]
    if len(nums) < 2:
        words = [_WORD_NUMS[w] for w in re.findall(r"[a-z]+", t) if w in _WORD_NUMS]
        nums = nums + words if len(nums + words) >= 2 else nums
    if event_type in ("BONIFICACAO", "SUBSCRICAO"):
        if len(nums) >= 2 and ("cada" in t or ":" in t or "para" in t):
            return {"new": nums[0], "held": nums[1]}
        pct = parse_decimal_br(raw) if "%" in raw else None
        if pct:
            held = int(round(100 / float(pct)))
            return {"new": 1, "held": held}
        return None
    if len(nums) >= 2:
        return {"from": nums[0], "to": nums[1]}
    return None


def normalize_isin(raw: str | None) -> str | None:
    if not raw:
        return None
    m = re.search(r"\b([A-Z]{2}[A-Z0-9]{9}\d)\b", raw.upper().replace(" ", ""))
    return m[1] if m else None


def normalize_ticker(raw: str | None) -> str | None:
    if not raw:
        return None
    m = re.search(r"\b([A-Z]{4}\d{1,2})\b", raw.upper())
    return m[1] if m else None


def normalize_cnpj(raw: str | None) -> str | None:
    if not raw:
        return None
    digits = re.sub(r"\D", "", raw)
    if len(digits) != 14:
        return None
    return f"{digits[:2]}.{digits[2:5]}.{digits[5:8]}/{digits[8:12]}-{digits[12:]}"


def share_class_from_ticker(ticker: str | None) -> str | None:
    if not ticker:
        return None
    m = re.match(r"^[A-Z]{4}(\d{1,2})$", ticker)
    if not m:
        return None
    return {"3": "ON", "4": "PN", "5": "PNA", "6": "PNB", "7": "PNC", "8": "PND", "11": "UNIT"}.get(m[1])


def normalize_share_class(raw: str | None) -> str | None:
    if not raw:
        return None
    t = norm_text(raw)
    if "unit" in t:
        return "UNIT"
    for code in ("pna", "pnb", "on", "pn"):
        if re.search(rf"\b{code}\b", t):
            return code.upper()
    if "ordinaria" in t:
        return "ON"
    if "preferencia" in t:
        return "PN"
    return None


def normalize_approval_body(raw: str | None) -> str | None:
    if not raw:
        return None
    t = norm_text(raw)
    if "assembleia geral ordinaria e extraordinaria" in t or "agoe" in t or "ago/e" in t:
        return "AGOE"
    if "extraordinaria" in t or re.search(r"\bage\b", t):
        return "AGE"
    if "assembleia geral ordinaria" in t or re.search(r"\bago\b", t):
        return "AGO"
    if "conselho de administracao" in t or re.search(r"\brca\b", t):
        return "RCA"
    if "diretoria" in t:
        return "DIRETORIA"
    return None


def decimal_str(d: Decimal | None) -> str | None:
    return None if d is None else format(d, "f")
