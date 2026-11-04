"""Grounding: find the source evidence (page, quote, char span, bbox) for every extracted value."""

from __future__ import annotations

import re
import unicodedata
from datetime import date
from decimal import Decimal

from rapidfuzz import fuzz

from .models import Evidence
from .normalize import normalize_cnpj, parse_date, parse_decimal_br
from .parsing.document import ParsedDocument

_QUOTES = {"“": '"', "”": '"', "’": "'"}


def normalized_with_map(text: str) -> tuple[str, list[int]]:
    """Same normalization as normalize.norm_text, plus a map normalized-index → original-index."""
    out: list[str] = []
    idx: list[int] = []
    for i, c in enumerate(text):
        if c.isspace():
            if out and out[-1] != " ":
                out.append(" ")
                idx.append(i)
            continue
        c = _QUOTES.get(c, c)
        n = "".join(ch for ch in unicodedata.normalize("NFKD", c) if not unicodedata.combining(ch)).lower()
        for ch in n:
            out.append(ch)
            idx.append(i)
    while out and out[-1] == " ":
        out.pop()
        idx.pop()
    return "".join(out), idx


def _norm_doc(doc: ParsedDocument) -> tuple[str, list[int]]:
    cached = getattr(doc, "_norm_cache", None)
    if cached is None:
        cached = normalized_with_map(doc.full_text)
        doc._norm_cache = cached  # type: ignore[attr-defined]
    return cached


def locate_normalized(doc: ParsedDocument, s: int, e: int) -> tuple[int, int] | None:
    _, idx = _norm_doc(doc)
    if not idx or s >= len(idx):
        return None
    return idx[s], idx[min(e, len(idx)) - 1] + 1


def make_evidence(doc: ParsedDocument, a: int, b: int, match: str) -> Evidence:
    lines = doc.lines_in(a, b)
    confs = [ln.ocr_conf for ln in lines if ln.ocr_conf is not None]
    bbox = doc.span_bbox(a, b)
    context = " ".join(ln.text for ln in lines) if lines else doc.full_text[a:b]
    return Evidence(page=lines[0].page if lines else 1, quote=context.strip()[:300], char_span=(a, b),
                    bbox=list(bbox) if bbox else None, match=match,  # type: ignore[arg-type]
                    ocr_confidence=min(confs) if confs else None)


def _find_all(hay: str, needle: str) -> list[int]:
    out, start = [], 0
    while needle:
        i = hay.find(needle, start)
        if i < 0:
            break
        out.append(i)
        start = i + 1
    return out


def ground(doc: ParsedDocument, raw: str | None, kind: str, typed=None, max_hits: int = 3) -> tuple[list[Evidence], float]:
    """Return (evidence list, evidence score). Score: 1.0 exact, 0.95 normalized/typed, ≤0.8 fuzzy, 0 not found."""
    if not raw or not str(raw).strip():
        return [], 0.0
    raw = str(raw).strip()
    text = doc.full_text
    hits = _find_all(text, raw)
    if hits:
        return [make_evidence(doc, h, h + len(raw), "EXACT") for h in hits[:max_hits]], 1.0
    ntext, _ = _norm_doc(doc)
    nraw, _ = normalized_with_map(raw)
    hits = _find_all(ntext, nraw)
    if hits and len(nraw) >= 2:
        evs = []
        for h in hits[:max_hits]:
            span = locate_normalized(doc, h, h + len(nraw))
            if span:
                evs.append(make_evidence(doc, span[0], span[1], "NORMALIZED"))
        if evs:
            return evs, 0.95
    typed_evs = _typed_matches(doc, kind, typed, max_hits)
    if typed_evs:
        return typed_evs, 0.95
    if len(nraw) >= 4:
        al = fuzz.partial_ratio_alignment(nraw, ntext, score_cutoff=85)
        if al:
            span = locate_normalized(doc, al.dest_start, al.dest_end)
            if span:
                score = round(al.score / 100 * 0.8, 3)
                return [make_evidence(doc, span[0], span[1], "FUZZY")], score
    return [], 0.0


_DATE_RX = re.compile(r"\b\d{1,2}[/.-]\d{1,2}[/.-]\d{4}\b|\b\d{1,2}º?\s+de\s+[a-zç]+\s+de\s+\d{4}\b", re.IGNORECASE)
_NUM_RX = re.compile(r"\d[\d.]*,\d+|\d+\.\d+")


def _typed_matches(doc: ParsedDocument, kind: str, typed, max_hits: int) -> list[Evidence]:
    text = doc.full_text
    evs: list[Evidence] = []
    if kind == "date" and isinstance(typed, date):
        for m in _DATE_RX.finditer(text):
            if parse_date(m[0]) == typed:
                evs.append(make_evidence(doc, m.start(), m.end(), "NORMALIZED"))
    elif kind in ("amount", "rate") and isinstance(typed, Decimal):
        targets = {typed, typed * 100}
        for m in _NUM_RX.finditer(text):
            d = parse_decimal_br(m[0])
            if d is not None and d in targets:
                evs.append(make_evidence(doc, m.start(), m.end(), "NORMALIZED"))
    elif kind == "cnpj" and typed:
        digits = re.sub(r"\D", "", str(typed))
        for m in re.finditer(r"\d{2}\.?\d{3}\.?\d{3}/?\d{4}-?\d{2}", text):
            if normalize_cnpj(m[0]) and re.sub(r"\D", "", m[0]) == digits:
                evs.append(make_evidence(doc, m.start(), m.end(), "NORMALIZED"))
    elif kind in ("isin", "ticker") and typed:
        for m in re.finditer(re.escape(str(typed)), text, re.IGNORECASE):
            evs.append(make_evidence(doc, m.start(), m.end(), "NORMALIZED"))
    return evs[:max_hits]


def verify_quote(doc: ParsedDocument, quote: str, threshold: float = 90) -> Evidence | None:
    """Used to re-verify evidence cited by an LLM agent."""
    if not quote or len(quote.strip()) < 3:
        return None
    evs, score = ground(doc, quote, "text")
    if evs and (score >= 0.95 or fuzz.partial_ratio(normalized_with_map(quote)[0], _norm_doc(doc)[0]) >= threshold):
        e = evs[0]
        e.match = "AGENT"
        return e
    return None
