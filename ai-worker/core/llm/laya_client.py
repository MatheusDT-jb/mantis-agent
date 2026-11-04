"""Laya (Convai Innovations, Apache-2.0) — non-autoregressive decision model used as an independent event-type voter.

Laya never generates text: it scores typed questions against the document in one forward pass and returns a
probability per option. We use the multilingual checkpoint (Portuguese notices) and apply temperature scaling
fitted on labeled documents (`config/laya_calibration.json`, produced by `tests/eval/calibrate_laya.py`), because
the raw checkpoint is over-confident. Laya cannot extract free values (dates, amounts), so it only votes on the type.

If the package or model is unavailable, or CAE_LAYA=0, every call returns None and classification falls back to the
keyword markers with a capped confidence (every document is then investigated).
"""

from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from .. import usage

os.environ.setdefault("USE_TF", "0")  # transformers otherwise probes TensorFlow and can hang on import

log = logging.getLogger(__name__)

ENABLED = os.environ.get("CAE_LAYA", "1").lower() not in ("0", "false", "no", "off")
LAYA_MODEL = os.environ.get("CAE_LAYA_MODEL", "multilingual")
LAYA_MAX_LEN = int(os.environ.get("CAE_LAYA_MAX_LEN", "2048"))
CALIBRATION_FILE = Path(__file__).resolve().parents[2] / "config" / "laya_calibration.json"
QUESTION_VERSION = "laya.event_type.v1"

EVENT_QUESTION = {
    "type": "choice",
    "instructions": "Qual é o tipo do evento corporativo anunciado? Decida pelo conteúdo do texto "
                    "(base legal, tributação, redação), não pelo título.",
    "criteria": {
        "DIVIDENDO": "dividendos, distribuição de lucros ou reservas aos acionistas",
        "JCP": "juros sobre capital próprio, remuneração do capital próprio, Lei 9.249/95, IRRF 15% ou 17,5%",
        "BONIFICACAO": "bonificação em ações, capitalização de reservas com emissão de ações novas",
        "GRUPAMENTO": "grupamento ou inplit de ações (várias ações viram uma)",
        "DESDOBRAMENTO": "desdobramento ou split de ações (uma ação vira várias)",
        "SUBSCRICAO": "aumento de capital por subscrição, direito de subscrição",
        "AMORTIZACAO": "amortização de ações ou cotas",
        "RENDIMENTO": "rendimentos de fundo de investimento imobiliário (FII)",
        "RESTITUICAO_CAPITAL": "redução de capital com restituição em dinheiro aos acionistas",
        "OUTRO": "outro tipo de evento corporativo",
        "NAO_EVENTO": "o texto não é um aviso de evento corporativo",
    },
}


@dataclass
class LayaVote:
    label: str
    probability: float                      # calibrated probability of `label`
    probabilities: dict[str, float]         # calibrated distribution over all options
    raw_probability: float                  # uncalibrated probability of `label`
    temperature: float = 1.0
    duration_ms: int = 0
    model: str = LAYA_MODEL
    extra: dict = field(default_factory=dict)

    def p(self, label: str) -> float:
        return self.probabilities.get(label, 0.0)


_router = None
_lock = threading.Lock()
_failed: str | None = None


def _get_router():
    global _router, _failed
    if _router is not None or _failed:
        return _router
    with _lock:
        if _router is None and not _failed:
            try:
                from laya import Router

                t0 = time.perf_counter()
                r = Router()
                r.predict("aviso aos acionistas", {"q": EVENT_QUESTION}, model=LAYA_MODEL, max_len=512)  # warm load
                _router = r
                log.info("Laya %s loaded in %.1fs", LAYA_MODEL, time.perf_counter() - t0)
            except Exception as e:  # noqa: BLE001 — optional dependency; degrade gracefully
                _failed = f"{type(e).__name__}: {e}"
                log.warning("Laya unavailable, classification falls back to keyword markers (%s)", _failed)
    return _router


def preload() -> bool:
    """Load the model ahead of the first document (call from a background thread at startup)."""
    return ENABLED and _get_router() is not None


def status() -> dict:
    return {"enabled": ENABLED, "loaded": _router is not None, "error": _failed, "model": LAYA_MODEL,
            "temperature": load_temperature()}


def load_temperature() -> float:
    try:
        return float(json.loads(CALIBRATION_FILE.read_text(encoding="utf-8"))["event_type"]["temperature"])
    except (OSError, KeyError, ValueError, TypeError):
        return 1.0


def apply_temperature(probs: dict[str, float], t: float) -> dict[str, float]:
    """Temperature scaling on log-probabilities (p_i ∝ p_i^(1/T)); T > 1 softens an over-confident model."""
    logits = {k: math.log(max(v, 1e-9)) / t for k, v in probs.items()}
    m = max(logits.values())
    ex = {k: math.exp(v - m) for k, v in logits.items()}
    z = sum(ex.values())
    return {k: v / z for k, v in ex.items()}


def raw_event_probabilities(text: str) -> tuple[dict[str, float], int] | None:
    """Uncalibrated Laya distribution over event types (used by calibration and by `classify_event`)."""
    if not ENABLED:
        return None
    router = _get_router()
    if router is None:
        return None
    t0 = time.perf_counter()
    try:
        ans = router.predict(text, {"event_type": EVENT_QUESTION}, model=LAYA_MODEL, max_len=LAYA_MAX_LEN)
        probs = {str(k): float(v) for k, v in ans["answers"]["event_type"]["probabilities"].items()}
    except Exception as e:  # noqa: BLE001
        log.warning("Laya prediction failed: %s", e)
        return None
    ms = int((time.perf_counter() - t0) * 1000)
    usage.record("laya", f"convaiinnovations/laya:{LAYA_MODEL}", duration_ms=ms)
    return probs, ms


def classify_event(text: str) -> LayaVote | None:
    out = raw_event_probabilities(text)
    if not out:
        return None
    raw, ms = out
    t = load_temperature()
    cal = apply_temperature(raw, t)
    label = max(cal, key=cal.get)
    return LayaVote(label=label, probability=round(cal[label], 4),
                    probabilities={k: round(v, 4) for k, v in sorted(cal.items(), key=lambda x: -x[1])},
                    raw_probability=round(raw.get(label, 0.0), 4), temperature=t, duration_ms=ms)
