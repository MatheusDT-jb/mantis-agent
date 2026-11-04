"""Event-type classification: Laya decides, deterministic body markers guard it.

- Laya (decision model, calibrated probabilities) picks the label; its calibrated probability is the confidence.
- A deterministic keyword classifier on the body (legal basis, tax) is an independent cross-check. Any disagreement
  lowers the confidence below the threshold (→ Copilot investigation / human review). When Laya is not confident and
  strong body markers point elsewhere, the markers set the label: tax treatment depends on the legal basis.
- No generative model is involved, so classification needs no Ollama.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .fields import TAX_NOTES
from .llm import laya_client
from .models import Alternative, Classification, Evidence
from .normalize import norm_text
from .parsing.document import ParsedDocument

PROMPT_VERSION = "classify.v2-laya"
STRONG_MARKERS = 4.0          # keyword score at which body markers are decisive
LAYA_CONFIDENT = 0.90         # below this, strong disagreeing markers set the label
DISAGREE_FACTOR = 0.7         # confidence penalty when the voters disagree
KEYWORDS_ONLY_STRONG = 0.6    # Laya unavailable: confidence from strong markers alone (always investigated)
KEYWORDS_ONLY_WEAK = 0.4

# (pattern on normalized text, weight). JCP markers are strong because JCP notices also talk about "dividendo mínimo".
KEYWORDS: dict[str, list[tuple[str, float]]] = {
    "JCP": [(r"juros sobre (o )?capital proprio", 4), (r"remuneracao do capital proprio", 4), (r"\bjcp\b", 3),
            (r"9\.249", 3), (r"\btjlp\b", 2), (r"taxa de juros de longo prazo", 2), (r"capital proprio", 1)],
    "DIVIDENDO": [(r"dividendos?\b", 1.5), (r"dividendos? intercala", 1), (r"dividendos? intermedia", 1)],
    "BONIFICACAO": [(r"bonificacao", 4), (r"capitalizacao de reservas", 1)],
    "GRUPAMENTO": [(r"grupamento", 4), (r"\binplit\b", 4), (r"negociadas? (ja )?grupadas", 2)],
    "DESDOBRAMENTO": [(r"desdobramento", 4), (r"\bsplit\b", 3)],
    "SUBSCRICAO": [(r"direito de subscricao", 4), (r"aumento de capital .{0,40}subscricao", 3)],
    "AMORTIZACAO": [(r"amortizacao de (acoes|cotas)", 4)],
    "RENDIMENTO": [(r"\brendimentos?\b", 2), (r"\bfii\b|fundo de investimento imobiliario", 2)],
    "RESTITUICAO_CAPITAL": [(r"reducao (do|de) capital", 3), (r"restituicao de capital", 4)],
}
# Phrases that mention a type without announcing it (e.g. JCP "imputado ao dividendo mínimo obrigatório").
DISCOUNTS = [(r"dividendos? (minimo )?obrigatorio", "DIVIDENDO", 1.5), (r"ex-dividendos?", "DIVIDENDO", 0.5)]

SUBTYPES = [(r"intercala", "INTERCALAR"), (r"intermediari", "INTERMEDIARIO"), (r"complementa", "COMPLEMENTAR"),
            (r"retifica", "RETIFICACAO"), (r"cancelamento", "CANCELAMENTO")]


@dataclass
class KeywordVote:
    label: str | None
    scores: dict[str, float] = field(default_factory=dict)
    title_label: str | None = None
    hits: list[tuple[str, int, int]] = field(default_factory=list)  # (label, start, end) in normalized text


def keyword_vote(text: str, title: str) -> KeywordVote:
    t = norm_text(text)
    scores: dict[str, float] = {}
    hits: list[tuple[str, int, int]] = []
    for label, pats in KEYWORDS.items():
        for pat, w in pats:
            ms = list(re.finditer(pat, t))
            if ms:
                scores[label] = scores.get(label, 0) + w * min(len(ms), 3)
                hits.extend((label, m.start(), m.end()) for m in ms[:2])
    for pat, label, w in DISCOUNTS:
        n = len(re.findall(pat, t))
        if n and label in scores:
            scores[label] = max(0.0, scores[label] - w * n)
    label = max(scores, key=scores.get) if scores and max(scores.values()) > 0 else None
    tt = norm_text(title)
    title_label = None
    for lab, pats in KEYWORDS.items():
        if any(re.search(p, tt) for p, w in pats if w >= 1.5):
            title_label = lab
            break
    return KeywordVote(label=label, scores={k: round(v, 2) for k, v in scores.items()}, title_label=title_label,
                       hits=hits)


def find_title(doc: ParsedDocument) -> str:
    for ln in doc.lines[:12]:
        if re.search(r"aviso aos acionistas|comunicado|fato relevante", norm_text(ln.text)):
            idx = doc.lines.index(ln)
            nxt = doc.lines[idx + 1].text if idx + 1 < len(doc.lines) else ""
            return f"{ln.text} {nxt}" if len(ln.text) < 30 else ln.text
    return doc.lines[0].text if doc.lines else ""


@dataclass
class ModelVote:
    """Event-type vote from a generative model (Copilot-only mode): label + self-reported confidence."""
    label: str
    probability: float
    model: str
    reason: str = ""

    def p(self, label: str) -> float:
        return self.probability if label == self.label else 0.0


MODEL_SELF_CAP = 0.90  # self-reported confidence counts above this only when the body markers corroborate it


def decide_label(decider: laya_client.LayaVote | ModelVote | None, vote: KeywordVote,
                 name: str = "Laya") -> tuple[str, float, list[str]]:
    """Combine the decider (Laya, or Copilot in Copilot-only mode) with the keyword cross-check.
    Returns (label, confidence, justification notes)."""
    kw = vote.label
    strong_kw = kw is not None and vote.scores.get(kw, 0) >= STRONG_MARKERS
    if decider is None:
        if kw is None:
            return "OUTRO", 0.0, [f"{name} unavailable and no body markers → OUTRO (needs review)"]
        conf = KEYWORDS_ONLY_STRONG if strong_kw else KEYWORDS_ONLY_WEAK
        return kw, conf, [f"{name} unavailable → body markers decide {kw} (confidence capped at {conf})"]
    if kw is None or kw == decider.label:
        note = "body markers agree" if kw else f"no body markers ({name} alone)"
        return decider.label, round(decider.probability, 4), [note]
    if strong_kw and decider.probability < LAYA_CONFIDENT:
        conf = round(max(decider.p(kw), 1 - decider.probability) * DISAGREE_FACTOR, 4)
        note = (f"{name} not confident ({decider.label} p={decider.probability:.2f}) and strong body markers "
                f"(legal basis/tax) indicate {kw} → markers set the label; confidence lowered for investigation")
        return kw, conf, [note]
    conf = round(decider.probability * DISAGREE_FACTOR, 4)
    return decider.label, conf, [f"body markers indicate {kw} → confidence lowered for investigation"]


def classify(doc: ParsedDocument) -> tuple[Classification, laya_client.LayaVote | None]:
    """Hybrid mode: Laya decides, keyword markers guard it."""
    title = find_title(doc)
    vote = keyword_vote(doc.full_text, title)
    laya = laya_client.classify_event(doc.full_text)
    final, confidence, notes = decide_label(laya, vote)
    parts = []
    if laya:
        parts.append(f"Laya → {laya.label} (calibrated p={laya.probability:.2f}, p({final})={laya.p(final):.2f}, "
                     f"T={laya.temperature:g})")
    alternatives = ([Alternative(event_type=k, p=v) for k, v in list(laya.probabilities.items())[:4]] if laya
                    else [Alternative(event_type=final, p=confidence)])
    kw_part = f"keyword classifier → {vote.label or 'none'} (scores {vote.scores})"
    cls = _build(doc, title, vote, final, confidence, [*parts, kw_part, *notes], alternatives)
    cls.classifier = f"laya:{laya_client.LAYA_MODEL}" if laya else "keywords"
    cls.laya_label = laya.label if laya else None
    cls.laya_probability = laya.probability if laya else None
    cls.laya_probabilities = dict(list(laya.probabilities.items())[:4]) if laya else {}
    return cls, laya


def classify_with_model(doc: ParsedDocument, mv: ModelVote | None) -> Classification:
    """Copilot-only mode: the model decides; its self-reported confidence is capped at MODEL_SELF_CAP unless the
    deterministic body markers agree with it. The same keyword guard as hybrid mode applies."""
    title = find_title(doc)
    vote = keyword_vote(doc.full_text, title)
    capped = None
    if mv is not None:
        p = mv.probability if vote.label == mv.label else min(mv.probability, MODEL_SELF_CAP)
        capped = ModelVote(label=mv.label, probability=round(p, 4), model=mv.model, reason=mv.reason)
    final, confidence, notes = decide_label(capped, vote, name=f"Copilot ({mv.model})" if mv else "Copilot")
    parts = []
    if mv is not None:
        parts.append(f"Copilot {mv.model} → {mv.label} (self-reported p={mv.probability:.2f}"
                     + (f", capped at {MODEL_SELF_CAP} without corroboration" if capped and capped.probability < mv.probability else "")
                     + ")")
    parts.append(f"keyword classifier → {vote.label or 'none'} (scores {vote.scores})")
    parts += notes
    if mv is not None and mv.reason:
        parts.append(f"model rationale: {mv.reason[:300]}")
    cls = _build(doc, title, vote, final, confidence, parts, [Alternative(event_type=final, p=confidence)])
    cls.classifier = f"copilot:{mv.model}" if mv else "keywords"
    cls.llm_label = mv.label if mv else None
    cls.llm_probability = mv.probability if mv else None
    return cls


def _build(doc: ParsedDocument, title: str, vote: KeywordVote, final: str, confidence: float, parts: list[str],
           alternatives: list[Alternative]) -> Classification:
    declared = vote.title_label
    conflict = bool(declared and declared != final and final != "NAO_EVENTO")
    subtype = None
    nt = norm_text(title + " " + doc.full_text[:3000])
    for pat, st in SUBTYPES:
        if re.search(pat, nt):
            subtype = st
            break
    evidence = []
    for label, s, e in vote.hits:
        if label == final:
            evidence.append(_evidence_from_norm(doc, s, e))
        if len(evidence) >= 3:
            break
    if conflict:
        parts = parts + [f"title declares {declared} but body indicates {final}"]
    return Classification(
        event_type=final, event_subtype=subtype, declared_type_in_title=declared, conflict=conflict,
        confidence=confidence, keyword_label=vote.label, keyword_scores=vote.scores,
        alternatives=alternatives, multi_event_suspected=_multi_event_markers(doc.full_text),
        justification="; ".join(parts), evidence=[e for e in evidence if e], tax_treatment_note=TAX_NOTES.get(final),
    )


def _multi_event_markers(text: str) -> bool:
    t = norm_text(text)
    return len(re.findall(r"valor bruto", t)) >= 2 and bool(re.search(r"juros sobre", t)) and bool(
        re.search(r"dividendos? (no valor|de r\$)", t))


def _evidence_from_norm(doc: ParsedDocument, s: int, e: int) -> Evidence | None:
    """Map a span in normalized full text back to the original text (lengths differ only by whitespace runs)."""
    from .grounding import locate_normalized

    span = locate_normalized(doc, s, e)
    if not span:
        return None
    a, b = span
    line = doc.lines_in(a, b)
    return Evidence(page=line[0].page if line else 1, quote=doc.full_text[a:b], char_span=(a, b),
                    bbox=list(doc.span_bbox(a, b)) if doc.span_bbox(a, b) else None, match="EXACT",
                    ocr_confidence=line[0].ocr_conf if line else None)
