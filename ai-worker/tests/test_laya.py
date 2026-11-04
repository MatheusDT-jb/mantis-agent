import math

from core.classify import DISAGREE_FACTOR, KEYWORDS_ONLY_STRONG, KeywordVote, decide_label
from core.llm.laya_client import LayaVote, apply_temperature


def _laya(label: str, p: float, **others: float) -> LayaVote:
    probs = {label: p, **others}
    return LayaVote(label=label, probability=p, probabilities=probs, raw_probability=p)


def test_temperature_one_is_identity():
    p = {"A": 0.7, "B": 0.2, "C": 0.1}
    out = apply_temperature(p, 1.0)
    assert all(math.isclose(out[k], p[k], rel_tol=1e-9) for k in p)


def test_temperature_softens_overconfidence_and_keeps_argmax():
    p = {"DIVIDENDO": 0.992, "JCP": 0.006, "OUTRO": 0.002}
    out = apply_temperature(p, 2.5)
    assert max(out, key=out.get) == "DIVIDENDO"
    assert out["DIVIDENDO"] < 0.992 and out["JCP"] > 0.006
    assert math.isclose(sum(out.values()), 1.0, rel_tol=1e-9)


def test_laya_decides_when_markers_agree():
    label, conf, _ = decide_label(_laya("DIVIDENDO", 0.95), KeywordVote(label="DIVIDENDO", scores={"DIVIDENDO": 3}))
    assert (label, conf) == ("DIVIDENDO", 0.95)


def test_laya_alone_when_no_markers():
    label, conf, _ = decide_label(_laya("GRUPAMENTO", 0.93), KeywordVote(label=None))
    assert (label, conf) == ("GRUPAMENTO", 0.93)


def test_strong_markers_set_label_when_laya_unsure():
    # doc 03: title says dividend, body is JCP (remuneração do capital próprio, TJLP); Laya leans DIVIDENDO at 0.48
    vote = KeywordVote(label="JCP", scores={"JCP": 7, "DIVIDENDO": 1})
    label, conf, _ = decide_label(_laya("DIVIDENDO", 0.48, JCP=0.10), vote)
    assert label == "JCP"
    assert conf < 0.90  # always investigated


def test_confident_laya_keeps_label_but_is_investigated_on_disagreement():
    vote = KeywordVote(label="JCP", scores={"JCP": 7})
    label, conf, _ = decide_label(_laya("DIVIDENDO", 0.97, JCP=0.02), vote)
    assert label == "DIVIDENDO"
    assert conf == round(0.97 * DISAGREE_FACTOR, 4) < 0.90


def test_weak_markers_never_override_laya():
    vote = KeywordVote(label="RENDIMENTO", scores={"RENDIMENTO": 2})
    label, conf, _ = decide_label(_laya("DIVIDENDO", 0.6), vote)
    assert label == "DIVIDENDO" and conf < 0.6


def test_laya_unavailable_falls_back_to_markers_below_threshold():
    label, conf, _ = decide_label(None, KeywordVote(label="JCP", scores={"JCP": 8}))
    assert (label, conf) == ("JCP", KEYWORDS_ONLY_STRONG)
    label, conf, _ = decide_label(None, KeywordVote(label=None))
    assert (label, conf) == ("OUTRO", 0.0)
