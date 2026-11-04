"""LangGraph pipeline: one graph run per document.

parse → classify → extract → validate → (investigate → revalidate)? → route
Every node emits step events (for the CLI progress and the UI dashboard via the backend).
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, TypedDict

from langgraph.graph import END, StateGraph

from ports.investigator import InvestigationContext, Investigator, NullInvestigator, PipelineModels

from . import classify as classify_mod
from . import extract as extract_mod
from . import usage as usage_mod
from .confidence import document_confidence, fuse
from .extract import build_fields, to_jsonable, typed_value
from .fields import FIELDS
from .golden import GoldenSet
from .grounding import ground, verify_quote
from .llm import laya_client
from .llm.ollama_client import DEFAULT_MODEL, LLMUnavailable
from .models import (
    Annotation, Audit, Classification, CorporateActionRecord, DocumentInfo, Evidence, Investigation, Routing, RunInfo,
    Validation,
)
from .parsing.document import ParsedDocument
from .parsing.registry import UnsupportedDocument, parse_file, sha256_of, sniff
from .policy import Policy
from .routing import decide, investigation_triggers
from .rules.engine import RuleContext, run_all

PIPELINE_VERSION = "1.1.0"
STAGES = ["parse", "classify", "extract", "validate", "investigate", "route"]


class RunCancelled(Exception):
    """The user cancelled the run; raised between stages so the current document stops cleanly."""


def _caused_by(e: BaseException, kind: type[BaseException]) -> bool:
    seen: set[int] = set()
    cur: BaseException | None = e
    while cur is not None and id(cur) not in seen:
        if isinstance(cur, kind):
            return True
        seen.add(id(cur))
        cur = cur.__cause__ or cur.__context__
    return False

Emit = Callable[[dict[str, Any]], None]


@dataclass
class RunConfig:
    run_id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    policy: Policy | None = None
    golden: GoldenSet | None = None
    model: str = DEFAULT_MODEL
    investigator: Investigator = field(default_factory=NullInvestigator)
    work_dir: Path = Path(".cache")
    emit: Emit = lambda e: None  # noqa: E731
    cancelled: Callable[[], bool] = lambda: False  # noqa: E731
    # "hybrid": Laya classifies, Ollama (`model`) extracts · "copilot": `cloud` classifies and extracts
    mode: str = "hybrid"
    cloud: PipelineModels | None = None

    @property
    def copilot_only(self) -> bool:
        return self.mode == "copilot"

    def models(self) -> dict[str, str | None]:
        inv = f"{self.investigator.name}:{getattr(self.investigator, 'model', None) or 'default'}"
        if self.copilot_only:
            cloud = self.cloud
            return {"classifier": f"copilot:{(cloud.classify_model if cloud else None) or 'default'}",
                    "extractor": f"copilot:{(cloud.extract_model if cloud else None) or 'default'}",
                    "investigator": inv}
        return {"classifier": f"convaiinnovations/laya:{laya_client.LAYA_MODEL}" if laya_client.ENABLED
                else "keywords-only (Laya disabled)",
                "extractor": f"{self.model}@ollama", "investigator": inv}


class DocState(TypedDict, total=False):
    path: str
    record_id: str
    doc: ParsedDocument
    error: tuple[str, str]
    classification: Classification
    fields: dict
    rules: list
    golden_validation: Any
    triggers: list[str]
    investigation: Investigation
    routing: Routing
    timings: dict[str, int]
    warnings: list[str]
    llm_meta: dict[str, Any]
    usage: list[usage_mod.UsageEntry]


class DocumentPipeline:
    def __init__(self, cfg: RunConfig):
        self.cfg = cfg
        g = StateGraph(DocState)
        g.add_node("parse", self._parse)
        g.add_node("classify", self._classify)
        g.add_node("extract", self._extract)
        g.add_node("validate", self._validate)
        g.add_node("investigate", self._investigate)
        g.add_node("route", self._route)
        g.set_entry_point("parse")
        g.add_conditional_edges("parse", lambda s: "rejected" if s.get("error") else "ok", {"rejected": END, "ok": "classify"})
        g.add_conditional_edges("classify", lambda s: "rejected" if s.get("error") else "ok", {"rejected": END, "ok": "extract"})
        g.add_conditional_edges("extract", lambda s: "rejected" if s.get("error") else "ok", {"rejected": END, "ok": "validate"})
        g.add_conditional_edges("validate", lambda s: "investigate" if s.get("triggers") else "route",
                                {"investigate": "investigate", "route": "route"})
        g.add_edge("investigate", "route")
        g.add_edge("route", END)
        self.graph = g.compile()

    # ------------------------------------------------------------------ helpers
    def _emit(self, s: DocState, stage: str, status: str, message: str = "", **extra) -> None:
        self.cfg.emit({"type": "step", "run_id": self.cfg.run_id, "record_id": s.get("record_id"),
                       "document": Path(s["path"]).name, "stage": stage, "status": status, "message": message,
                       "at": datetime.now(timezone.utc).isoformat(), **extra})

    def _usage(self, s: DocState, entries: list[usage_mod.UsageEntry]) -> list[usage_mod.UsageEntry]:
        """Emit one telemetry `usage` event per model call and return the document's accumulated usage."""
        for e in entries:
            self.cfg.emit({**e.to_event(document=Path(s["path"]).name, run_id=self.cfg.run_id),
                           "at": datetime.now(timezone.utc).isoformat()})
        return [*(s.get("usage") or []), *entries]

    async def _timed(self, s: DocState, stage: str, fn):
        if self.cfg.cancelled():
            raise RunCancelled("run cancelled")
        self._emit(s, stage, "running")
        t0 = time.perf_counter()
        try:
            update, status, msg = await fn()
        except (LLMUnavailable, Exception) as e:  # noqa: BLE001
            ms = int((time.perf_counter() - t0) * 1000)
            self._emit(s, stage, "failed", f"{type(e).__name__}: {e}", duration_ms=ms)
            code = "LLM_UNAVAILABLE" if isinstance(e, LLMUnavailable) else "PIPELINE_ERROR"
            return {"error": (code, f"{stage}: {e}"), "timings": {**s.get("timings", {}), stage: ms}}
        ms = int((time.perf_counter() - t0) * 1000)
        self._emit(s, stage, status, msg, duration_ms=ms)
        update["timings"] = {**s.get("timings", {}), **update.get("timings", {}), stage: ms}
        return update

    # ------------------------------------------------------------------ nodes
    async def _parse(self, s: DocState) -> dict:
        async def run():
            try:
                doc = await asyncio.to_thread(parse_file, Path(s["path"]), self.cfg.work_dir)
            except UnsupportedDocument as e:
                return {"error": (e.reason, str(e))}, "failed", f"{e.reason}: {e}"
            msg = f"{doc.source_kind} via {doc.parser}, {doc.pages} page(s), {len(doc.full_text)} chars"
            if doc.ocr_mean is not None:
                msg += f", OCR mean {doc.ocr_mean:.3f}"
            return {"doc": doc}, ("warning" if doc.is_ocr else "success"), msg
        return await self._timed(s, "parse", run)

    async def _classify(self, s: DocState) -> dict:
        async def run():
            if self.cfg.copilot_only:
                if self.cfg.cloud is None:
                    raise LLMUnavailable("Copilot-only mode needs a Copilot sign-in")
                mv, entries = await self.cfg.cloud.classify(s["doc"])
                cls = classify_mod.classify_with_model(s["doc"], mv)
                status = "warning" if cls.conflict or cls.confidence < self.cfg.policy.classification_accept else "success"
                msg = f"{cls.event_type} ({cls.confidence:.2f})" + (f" — title says {cls.declared_type_in_title}" if cls.conflict else "")
                msg += f"; Copilot {mv.model} {mv.label} ({mv.probability:.2f})" if mv else "; Copilot gave no answer (keywords only)"
                if cls.keyword_label and cls.keyword_label != cls.event_type:
                    msg += f"; keywords {cls.keyword_label}"
                elif mv and mv.label != cls.event_type:
                    msg += f"; body markers → {cls.event_type}"
                return {"classification": cls, "usage": self._usage(s, entries)}, status, msg
            collector = usage_mod.UsageCollector(purpose="classify", provider="local")
            with usage_mod.collecting(collector):
                cls, laya = await asyncio.to_thread(classify_mod.classify, s["doc"])
            status = "warning" if cls.conflict or cls.confidence < self.cfg.policy.classification_accept else "success"
            msg = f"{cls.event_type} ({cls.confidence:.2f})" + (f" — title says {cls.declared_type_in_title}" if cls.conflict else "")
            msg += f"; Laya {laya.label} ({laya.probability:.2f})" if laya else "; Laya unavailable (keywords only)"
            if cls.keyword_label and cls.keyword_label != cls.event_type:
                msg += f"; keywords {cls.keyword_label}"
            elif laya and laya.label != cls.event_type:
                msg += f"; body markers → {cls.event_type}"
            meta = {"laya_ms": laya.duration_ms} if laya else {}
            timings = {"classify_laya": laya.duration_ms} if laya else {}
            return ({"classification": cls, "llm_meta": meta, "timings": timings,
                     "usage": self._usage(s, collector.entries)}, status, msg)
        return await self._timed(s, "classify", run)

    async def _extract(self, s: DocState) -> dict:
        async def run():
            cls = s["classification"]
            if cls.event_type == "NAO_EVENTO":
                out = build_fields(s["doc"], cls.event_type, None)
                return {"fields": out.fields}, "skipped", "Not a corporate-action notice: extraction skipped"
            if self.cfg.copilot_only:
                if self.cfg.cloud is None:
                    raise LLMUnavailable("Copilot-only mode needs a Copilot sign-in")
                res, entries = await self.cfg.cloud.extract(s["doc"], cls.event_type)
                out = build_fields(s["doc"], cls.event_type, res)
                n = sum(1 for f in out.fields.values() if f.status in ("EXTRACTED", "INFERRED"))
                return ({"fields": out.fields, "usage": self._usage(s, entries)}, "success",
                        f"{n} fields extracted by Copilot {res.model} and grounded")
            collector = usage_mod.UsageCollector(purpose="extract", provider="local")
            with usage_mod.collecting(collector):
                res = await asyncio.to_thread(extract_mod.run_llm_extraction, s["doc"], cls.event_type, self.cfg.model)
                refined = await asyncio.to_thread(extract_mod.refine_uncertain, s["doc"], cls.event_type, res,
                                                  self.cfg.model)
            out = build_fields(s["doc"], cls.event_type, res)
            for k in refined:
                out.fields[k].annotations.append(Annotation(
                    author="pipeline", verdict="NOTE",
                    text="Re-asked in a focused single-field pass (first answer was an uncertain null or unparseable)"))
            n = sum(1 for f in out.fields.values() if f.status in ("EXTRACTED", "INFERRED"))
            return ({"fields": out.fields, "llm_meta": {**s.get("llm_meta", {}), "extract_ms": res.duration_ms},
                     "usage": self._usage(s, collector.entries)},
                    "success", f"{n} fields extracted and grounded" + (f"; re-asked {', '.join(refined)}" if refined else ""))
        return await self._timed(s, "extract", run)

    def _run_rules(self, s: DocState, fields: dict, cls: Classification):
        ctx = RuleContext(fields=fields, event_type=cls.event_type, golden=self.cfg.golden, policy=self.cfg.policy,
                          full_text=s["doc"].full_text, declared_type=cls.declared_type_in_title)
        golden_v, rules = run_all(ctx)
        fuse(fields, rules + golden_v.checks, self.cfg.policy)
        return golden_v, rules

    async def _validate(self, s: DocState) -> dict:
        async def run():
            cls, fields = s["classification"], s["fields"]
            golden_v, rules = self._run_rules(s, fields, cls)
            triggers = investigation_triggers(fields, rules + golden_v.checks, golden_v, cls, s["doc"].is_ocr,
                                              self.cfg.policy)
            fails = [r.rule_id for r in rules + golden_v.checks if r.result == "FAIL"]
            msg = f"golden {golden_v.status}; {len(rules) + len(golden_v.checks)} rules, failing: {', '.join(fails) or 'none'}"
            status = "failed" if any(r.result == "FAIL" and r.severity == "BLOCKING" for r in rules + golden_v.checks) \
                else "warning" if triggers else "success"
            return {"golden_validation": golden_v, "rules": rules, "triggers": triggers}, status, msg
        return await self._timed(s, "validate", run)

    async def _investigate(self, s: DocState) -> dict:
        async def run():
            ctx = InvestigationContext(doc=s["doc"], event_type=s["classification"].event_type,
                                       classification=s["classification"], fields=s["fields"], rules=s["rules"],
                                       golden_validation=s["golden_validation"], golden=self.cfg.golden,
                                       policy=self.cfg.policy, triggers=s["triggers"],
                                       extra={"models": self.cfg.models(), "mode": self.cfg.mode})
            inv = await self.cfg.investigator.investigate(ctx)
            inv.triggered = True
            inv.trigger_reasons = s["triggers"]
            update: dict[str, Any] = {"investigation": inv, "usage": self._usage(s, list(inv.usage))}
            if inv.error:
                return update, "warning", f"Investigation unavailable: {inv.error}"
            changed = self._merge_verdicts(s, inv)
            if changed:
                golden_v, rules = self._run_rules(s, s["fields"], s["classification"])
                update.update(golden_validation=golden_v, rules=rules)
            ok = sum(1 for v in inv.verdicts if v.evidence_verified)
            return update, "success", f"{len(inv.tool_calls)} tool calls, {ok}/{len(inv.verdicts)} verdicts with verified evidence"
        self._emit(s, "investigate", "queued", "; ".join(s["triggers"])[:300])
        return await self._timed(s, "investigate", run)

    def _merge_verdicts(self, s: DocState, inv: Investigation) -> bool:
        doc, fields, cls = s["doc"], s["fields"], s["classification"]
        changed = False
        for v in inv.verdicts:
            f = fields.get(v.field)
            if f is None:
                continue
            verified = [e for e in (verify_quote(doc, q) for q in v.evidence_quotes) if e]
            v.evidence_verified = bool(verified)
            conf = max(0.0, min(0.99, v.confidence_after))
            if v.verdict == "CONFIRMED" and verified and f.status in ("EXTRACTED", "INFERRED"):
                # A confirmation never lowers the extraction-based certainty; doubt must be expressed as UNRESOLVED.
                c = f.confidence
                prior = (c.llm if c.llm is not None else 0.97) * (c.evidence or 0.0) * (c.ocr if c.ocr is not None else 1.0)
                f.confidence.investigation = round(max(conf, prior), 4)
                f.evidence.extend(verified[:1])
                f.annotations.append(Annotation(author="copilot", verdict="CONFIRMED", text=v.note or "Confirmed",
                                                evidence_verified=True))
                changed = True
            elif v.verdict == "CORRECTED" and verified and v.value:
                spec = FIELDS[v.field]
                typed = typed_value(v.field, v.value, cls.event_type)
                evs, score = ground(doc, v.value, spec.kind, typed)
                if typed is not None and score > 0:
                    old = f.value
                    f.value, f.raw_text, f.status = to_jsonable(typed), v.value, "EXTRACTED"
                    f.evidence = evs + verified[:1]
                    f.confidence.evidence, f.confidence.investigation, f.confidence.llm = score, conf, None
                    f.annotations.append(Annotation(author="copilot", verdict="CORRECTED", evidence_verified=True,
                                                    text=f"{old!r} → {f.value!r}. {v.note}"))
                    changed = True
                else:
                    f.annotations.append(Annotation(author="copilot", verdict="NOTE", evidence_verified=False,
                                                    text=f"Proposed '{v.value}' rejected: not grounded in the source. {v.note}"))
            else:
                f.annotations.append(Annotation(author="copilot", verdict="UNRESOLVED" if v.verdict == "UNRESOLVED" else "NOTE",
                                                evidence_verified=bool(verified),
                                                text=(v.note or v.verdict) + ("" if verified or v.verdict == "UNRESOLVED"
                                                                              else " (evidence could not be verified)")))
        self._merge_classification(doc, cls, inv)
        return changed

    @staticmethod
    def _merge_classification(doc: ParsedDocument, cls: Classification, inv: Investigation) -> None:
        import json

        if not inv.classification_verdict:
            return
        c = json.loads(inv.classification_verdict)
        verified = [e for e in (verify_quote(doc, q) for q in c.get("evidence_quotes") or []) if e]
        conf = max(0.0, min(0.99, float(c.get("confidence") or 0)))
        proposed = c.get("event_type")
        # Judge by substance, not by the label: agreeing on the same type is a confirmation even if labelled "CHANGED"
        # (the model sometimes means "changed from the title's type").
        if proposed == cls.event_type and c.get("verdict") in ("CONFIRMED", "CHANGED") and verified:
            cls.confidence = round(max(cls.confidence, conf), 4)
            cls.evidence.extend(verified[:2])
            cls.justification += f"; Copilot confirmed {cls.event_type} ({conf:.2f}) with verified evidence: {c.get('note', '')}"
        elif c.get("verdict") == "CHANGED" and proposed and proposed != cls.event_type:
            cls.confidence = round(min(cls.confidence, 0.5), 4)
            cls.conflict = True
            cls.justification += f"; Copilot suggests {proposed} instead: {c.get('note', '')} → human decision"

    async def _route(self, s: DocState) -> dict:
        async def run():
            inv = s.get("investigation") or Investigation()
            doc_conf = document_confidence(s["fields"], s["classification"].confidence)
            routing = decide(s["fields"], s["rules"], s["golden_validation"], s["classification"], inv, doc_conf,
                             self.cfg.policy)
            status = {"AUTO_APPROVED": "success", "APPROVED_WITH_NOTES": "success", "HUMAN_REVIEW": "needs_human"}[routing.decision]
            msg = routing.decision + (f" [{routing.priority}]" if routing.priority else "")
            return {"routing": routing}, status, msg
        return await self._timed(s, "route", run)

    # ------------------------------------------------------------------ public
    async def process(self, path: Path) -> CorporateActionRecord:
        record_id = f"{path.stem}#1"
        state: DocState = {"path": str(path), "record_id": record_id, "timings": {}}
        try:
            final: DocState = await self.graph.ainvoke(state)
        except Exception as e:
            # LangGraph may wrap exceptions raised inside nodes: surface a cancellation as such.
            if self.cfg.cancelled() or _caused_by(e, RunCancelled):
                raise RunCancelled(f"run cancelled while processing {path.name}") from e
            raise
        return self._to_record(final)

    def _to_record(self, s: DocState) -> CorporateActionRecord:
        cfg = self.cfg
        path = Path(s["path"])
        doc: ParsedDocument | None = s.get("doc")
        if doc:
            info = DocumentInfo(file_name=path.name, sha256=doc.sha256, mime_type=doc.mime_type, size_bytes=doc.size_bytes,
                                pages=doc.pages, source_kind=doc.source_kind, parser=doc.parser,
                                ocr_mean_confidence=doc.ocr_mean, text_chars=len(doc.full_text))
        else:
            mime, _ = sniff(path)
            info = DocumentInfo(file_name=path.name, sha256=sha256_of(path), mime_type=mime, size_bytes=path.stat().st_size)
        run = RunInfo(run_id=cfg.run_id, processed_at=datetime.now(timezone.utc).isoformat(), pipeline_version=PIPELINE_VERSION,
                      policy_profile=cfg.policy.profile, pipeline_mode="copilot" if cfg.copilot_only else "hybrid",
                      models=cfg.models(), golden_records=cfg.golden.summary)
        prompts = ({"classify": "classify.copilot.v1", "extract": "extract.copilot.v1"} if cfg.copilot_only else
                   {"classify": classify_mod.PROMPT_VERSION, "laya": laya_client.QUESTION_VERSION,
                    "extract": extract_mod.PROMPT_VERSION})
        audit = Audit(prompt_versions={**prompts, "investigate": "investigate.v1"},
                      timings_ms=s.get("timings", {}), warnings=(doc.warnings if doc else []),
                      llm_usage=usage_mod.summarize(s.get("usage") or []))
        if s.get("error"):
            code, msg = s["error"]
            routing = Routing(decision="REJECTED" if code not in ("LLM_UNAVAILABLE", "PIPELINE_ERROR") else "HUMAN_REVIEW",
                              priority="HIGH",
                              reasons=[{"code": code, "priority": "HIGH", "message": msg}],  # type: ignore[list-item]
                              justification=f"Document could not be processed automatically: {msg}")
            return CorporateActionRecord(record_id=s["record_id"], document=info, run=run,
                                         classification=s.get("classification"), fields=s.get("fields") or {},
                                         routing=routing, audit=audit)
        return CorporateActionRecord(
            record_id=s["record_id"], document=info, run=run, classification=s["classification"], fields=s["fields"],
            validation=Validation(golden_record=s["golden_validation"], rules=s["rules"]),
            investigation=s.get("investigation") or Investigation(), routing=s["routing"], audit=audit)


def evidence_for(doc: ParsedDocument, a: int, b: int) -> Evidence:
    from .grounding import make_evidence

    return make_evidence(doc, a, b, "EXACT")
