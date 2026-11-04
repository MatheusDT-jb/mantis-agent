"""Golden records (reference data) loading, validation and lookup."""

from __future__ import annotations

import csv
import hashlib
import io
import re
from dataclasses import dataclass, field
from pathlib import Path

from rapidfuzz import fuzz

from .normalize import norm_text, normalize_cnpj

REQUIRED_COLUMNS = ["emissor", "cnpj", "isin", "ticker", "classe", "status"]
OPTIONAL_COLUMNS = ["segmento_listagem"]


@dataclass
class GoldenSet:
    records: list[dict[str, str]]
    sha256: str
    source: str
    errors: list[str] = field(default_factory=list)

    @property
    def summary(self) -> dict:
        return {"source": self.source, "sha256": self.sha256, "rows": len(self.records)}

    def lookup(self, isin: str | None = None, ticker: str | None = None, cnpj: str | None = None,
               name: str | None = None, fuzzy_threshold: float = 0.92) -> tuple[dict[str, str] | None, str | None, float]:
        """Return (record, matched_by, score). Priority: ISIN → ticker → CNPJ → fuzzy name."""
        if isin:
            for r in self.records:
                if r["isin"] == isin.upper():
                    return r, "ISIN", 1.0
        if ticker:
            for r in self.records:
                if r["ticker"] == ticker.upper():
                    return r, "TICKER", 1.0
        if cnpj:
            c = normalize_cnpj(cnpj)
            for r in self.records:
                if r["cnpj"] == c:
                    return r, "CNPJ", 1.0
        if name:
            best, best_score = None, 0.0
            for r in self.records:
                s = name_similarity(name, r["emissor"])
                if s > best_score:
                    best, best_score = r, s
            if best and best_score >= fuzzy_threshold:
                return best, "NAME_FUZZY", round(best_score, 4)
        return None, None, 0.0

    def search(self, query: str, limit: int = 5) -> list[tuple[dict[str, str], float]]:
        scored = [(r, max(name_similarity(query, r["emissor"]),
                          1.0 if query.upper() in (r["isin"], r["ticker"], r["cnpj"]) else 0.0)) for r in self.records]
        return sorted(scored, key=lambda x: -x[1])[:limit]


_SUFFIXES = r"\b(s\.?\s?a\.?|sa|cia\.?|companhia|participacoes|ltda)\b"


def name_similarity(a: str, b: str) -> float:
    na = re.sub(_SUFFIXES, " ", norm_text(a)).replace(".", " ")
    nb = re.sub(_SUFFIXES, " ", norm_text(b)).replace(".", " ")
    return fuzz.token_sort_ratio(na, nb) / 100


def parse_golden_csv(content: bytes, source: str = "upload") -> GoldenSet:
    text = content.decode("utf-8-sig", errors="replace")
    errors: list[str] = []
    try:
        dialect = csv.Sniffer().sniff(text[:2048], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    headers = [h.strip().lower() for h in (reader.fieldnames or [])]
    missing = [c for c in REQUIRED_COLUMNS if c not in headers]
    if missing:
        errors.append(f"Missing required columns: {', '.join(missing)}")
        return GoldenSet(records=[], sha256=hashlib.sha256(content).hexdigest(), source=source, errors=errors)
    records: list[dict[str, str]] = []
    seen_isin: set[str] = set()
    seen_ticker: set[str] = set()
    for i, row in enumerate(reader, start=2):
        r = {k.strip().lower(): (v or "").strip() for k, v in row.items() if k}
        r["isin"], r["ticker"] = r["isin"].upper(), r["ticker"].upper()
        r["classe"] = r["classe"].upper()
        if not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}\d", r["isin"]):
            errors.append(f"Line {i}: invalid ISIN format '{r['isin']}'")
        if not re.fullmatch(r"[A-Z]{4}\d{1,2}", r["ticker"]):
            errors.append(f"Line {i}: invalid ticker '{r['ticker']}'")
        cn = normalize_cnpj(r["cnpj"])
        if not cn:
            errors.append(f"Line {i}: invalid CNPJ '{r['cnpj']}'")
        else:
            r["cnpj"] = cn
        if r["isin"] in seen_isin:
            errors.append(f"Line {i}: duplicate ISIN {r['isin']}")
        if r["ticker"] in seen_ticker:
            errors.append(f"Line {i}: duplicate ticker {r['ticker']}")
        seen_isin.add(r["isin"])
        seen_ticker.add(r["ticker"])
        records.append(r)
    if not records:
        errors.append("CSV has no data rows")
    return GoldenSet(records=records, sha256=hashlib.sha256(content).hexdigest(), source=source, errors=errors)


def load_golden(path: Path) -> GoldenSet:
    return parse_golden_csv(Path(path).read_bytes(), source=Path(path).name)
