"""Fit Laya's temperature on labeled documents (writes config/laya_calibration.json).

The raw Laya checkpoint is over-confident (it ships uncalibrated). We fit a single temperature T for the event-type
question by minimizing negative log-likelihood. Eight documents are too few on their own, so every document is
expanded with label-preserving perturbations: full text, title removed, first half, second half.

Usage (from ai-worker/):  uv run python tests/eval/calibrate_laya.py [--docs ../documents]
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from core.llm import laya_client
from core.parsing.registry import parse_file


def variants(text: str) -> dict[str, str]:
    lines = text.splitlines()
    half = len(text) // 2
    return {"full": text, "no_title": "\n".join(lines[3:]), "first_half": text[:half], "second_half": text[half:]}


def nll(samples: list[tuple[dict[str, float], str]], t: float) -> float:
    return -sum(math.log(max(laya_client.apply_temperature(p, t)[y], 1e-12)) for p, y in samples) / len(samples)


def ece(samples: list[tuple[dict[str, float], str]], t: float, bins: int = 10) -> float:
    rows = []
    for p, y in samples:
        c = laya_client.apply_temperature(p, t)
        lab = max(c, key=c.get)
        rows.append((c[lab], lab == y))
    total = 0.0
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        sel = [r for r in rows if lo < r[0] <= hi or (b == 0 and r[0] == 0)]
        if sel:
            total += len(sel) / len(rows) * abs(sum(r[0] for r in sel) / len(sel) - sum(r[1] for r in sel) / len(sel))
    return total


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--docs", default=str(ROOT.parent / "documents"))
    ap.add_argument("--expected", default=str(ROOT / "tests" / "eval" / "expected" / "expected.json"))
    args = ap.parse_args()

    expected = json.loads(Path(args.expected).read_text(encoding="utf-8"))
    work = Path(tempfile.mkdtemp())
    samples: list[tuple[dict[str, float], str]] = []
    print(f"{'document':42} {'variant':12} {'label':12} {'laya':12} p_raw")
    for name, exp in expected.items():
        path = Path(args.docs) / name
        if not path.exists():
            print(f"skip {name} (not found)")
            continue
        text = parse_file(path, work).full_text
        for vname, vtext in variants(text).items():
            out = laya_client.raw_event_probabilities(vtext)
            if out is None:
                sys.exit(f"Laya unavailable: {laya_client.status()['error']}")
            probs, _ = out
            top = max(probs, key=probs.get)
            samples.append((probs, exp["event_type"]))
            print(f"{name[:42]:42} {vname:12} {exp['event_type']:12} {top:12} {probs[top]:.3f}")

    grid = [round(0.5 + 0.25 * i, 2) for i in range(119)]  # 0.5 … 30
    best = min(grid, key=lambda t: nll(samples, t))
    acc = sum(max(p, key=p.get) == y for p, y in samples) / len(samples)
    result = {
        "event_type": {"temperature": best, "question_version": laya_client.QUESTION_VERSION,
                       "model": laya_client.LAYA_MODEL, "samples": len(samples), "accuracy": round(acc, 4),
                       "nll_raw": round(nll(samples, 1.0), 4), "nll_calibrated": round(nll(samples, best), 4),
                       "ece_raw": round(ece(samples, 1.0), 4), "ece_calibrated": round(ece(samples, best), 4)},
        "fitted_at": datetime.now(UTC).isoformat(),
        "note": "Temperature scaling on log-probabilities; refit when the question wording or checkpoint changes.",
    }
    laya_client.CALIBRATION_FILE.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result["event_type"], indent=2))
    print(f"written {laya_client.CALIBRATION_FILE}")


if __name__ == "__main__":
    main()
