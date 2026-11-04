import math

from core.classify import fuse_confidence
from core.llm.laya_client import apply_temperature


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


def test_fusion_without_laya_keeps_base():
    assert fuse_confidence(0.95, None) == 0.95


def test_fusion_laya_disagreement_drops_below_threshold():
    assert fuse_confidence(0.98, 0.99) >= 0.90
    assert fuse_confidence(0.98, 0.20) < 0.90
