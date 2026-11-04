import asyncio
from pathlib import Path

from agents.copilot_pipeline import COPILOT_SELF_CAP, CopilotPipelineModels
from core.classify import MODEL_SELF_CAP, ModelVote, classify_with_model
from core.extract import LLM_KEYS, build_fields
from core.parsing.document import DocumentBuilder

TEXT = """BANCO MERIDIONAL DO BRASIL S.A.
AVISO AOS ACIONISTAS — Juros sobre o Capital Próprio (JCP)
O Conselho aprovou o crédito de Juros sobre o Capital Próprio (JCP), nos termos do art. 9º da Lei nº 9.249/95.
Valor bruto por ação preferencial R$ 0,1738420000
Data de pagamento 14/08/2026
Código de negociação BMRD4 (ISIN BRBMRDACNPR7)"""


def _doc():
    b = DocumentBuilder()
    b.add_text(1, TEXT)
    return b.finish(path=Path("x.pdf"), file_name="x.pdf", sha256="0", mime_type="application/pdf", size_bytes=1,
                    source_kind="NATIVE_PDF", parser="test")


def test_model_confidence_kept_when_markers_agree():
    cls = classify_with_model(_doc(), ModelVote(label="JCP", probability=0.98, model="m"))
    assert cls.event_type == "JCP" and cls.confidence == 0.98
    assert cls.classifier == "copilot:m" and cls.llm_label == "JCP" and cls.llm_probability == 0.98


def test_model_confidence_capped_without_corroboration():
    cls = classify_with_model(_doc(), ModelVote(label="DIVIDENDO", probability=0.99, model="m"))
    # strong JCP markers disagree: the self-reported 0.99 is capped at 0.90 and then lowered for the disagreement,
    # so the document is always investigated (the label is the model's, as with a confident Laya in hybrid mode)
    assert cls.event_type == "DIVIDENDO"
    assert cls.confidence == round(MODEL_SELF_CAP * 0.7, 4) < 0.90
    assert "capped at 0.9" in cls.justification


def test_no_model_answer_falls_back_to_markers():
    cls = classify_with_model(_doc(), None)
    assert cls.event_type == "JCP" and cls.classifier == "keywords" and cls.confidence < 0.90


class _FakeModels(CopilotPipelineModels):
    def __init__(self, answer):
        super().__init__(inv=None, classify_model="m1", extract_model="m2")  # type: ignore[arg-type]
        self.answer = answer

    async def _ask(self, system, prompt, schema, model, purpose, attachments=None):
        return self.answer, model, []


def test_extract_caps_self_confidence_and_grounds_values():
    answer = {k: {"value": "", "confidence": 0.2} for k in LLM_KEYS}
    answer["gross_amount_per_share"] = {"value": "R$ 0,1738420000", "confidence": 0.99}
    answer["payment_date"] = {"value": "14/08/2026", "confidence": 0.7}
    answer["isin"] = {"value": "BRXXXXXXXXX1", "confidence": 0.95}  # not in the document → rejected by grounding
    res, _ = asyncio.run(_FakeModels(answer).extract(_doc(), "JCP"))
    assert res.confidences["gross_amount_per_share"].p_geo == COPILOT_SELF_CAP
    assert res.confidences["payment_date"].p_geo == 0.7
    fields = build_fields(_doc(), "JCP", res).fields
    assert fields["gross_amount_per_share"].status == "EXTRACTED" and fields["gross_amount_per_share"].value == "0.1738420000"
    assert fields["gross_amount_per_share"].confidence.llm == COPILOT_SELF_CAP
    assert fields["isin"].status != "EXTRACTED"  # hallucination guard: value not found in the source


def test_classify_returns_none_for_unknown_label():
    mv, _ = asyncio.run(_FakeModels({"event_type": "FOO", "confidence": 0.9, "reason": ""}).classify(_doc()))
    assert mv is None
    mv, _ = asyncio.run(_FakeModels({"event_type": "JCP", "confidence": 1.7, "reason": "Lei 9.249"}).classify(_doc()))
    assert mv.label == "JCP" and mv.probability == 1.0 and mv.model == "m1"
