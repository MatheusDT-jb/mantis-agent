"""JSON snapshot of a paused document (planning/11 §3).

When an AI step is handed to an MCP client, the document's pipeline state is saved by the backend (encrypted, like
every other copy of the document's values) and sent back with the client's answer. The worker stays stateless and
resumes exactly where it stopped, without re-running earlier model calls (a different extraction could otherwise
contradict the verdict the client gave).
"""

from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import Any

from .models import Classification, FieldResult, GoldenValidation, Investigation, Routing, RuleResult
from .parsing.document import Line, ParsedDocument
from .usage import UsageEntry

VERSION = 1


def _round_box(b):
    return None if b is None else [round(float(v), 2) for v in b]


def dump_document(doc: ParsedDocument) -> dict[str, Any]:
    return {
        "file_name": doc.file_name, "sha256": doc.sha256, "mime_type": doc.mime_type, "size_bytes": doc.size_bytes,
        "source_kind": doc.source_kind, "parser": doc.parser, "pages": doc.pages, "full_text": doc.full_text,
        "lines": [{"page": ln.page, "text": ln.text, "start": ln.start, "end": ln.end, "bbox": _round_box(ln.bbox),
                   "ocr_conf": ln.ocr_conf} for ln in doc.lines],
        "char_boxes": [_round_box(b) for b in doc.char_boxes],
        "warnings": list(doc.warnings),
        # Page images are not kept: MCP clients get them rendered on demand from the stored document.
    }


def load_document(d: dict[str, Any]) -> ParsedDocument:
    return ParsedDocument(
        path=Path(d["file_name"]), file_name=d["file_name"], sha256=d["sha256"], mime_type=d["mime_type"],
        size_bytes=d["size_bytes"], source_kind=d["source_kind"], parser=d["parser"], pages=d.get("pages", 0),
        lines=[Line(page=ln["page"], text=ln["text"], start=ln["start"], end=ln["end"],
                    bbox=tuple(ln["bbox"]) if ln.get("bbox") else None, ocr_conf=ln.get("ocr_conf"))
               for ln in d.get("lines", [])],
        full_text=d.get("full_text", ""),
        char_boxes=[tuple(b) if b else None for b in d.get("char_boxes", [])],
        warnings=list(d.get("warnings", [])),
    )


def dump_state(state: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"version": VERSION, "path": Path(state["path"]).name, "record_id": state["record_id"],
                           "timings": dict(state.get("timings") or {}), "warnings": list(state.get("warnings") or []),
                           "llm_meta": dict(state.get("llm_meta") or {}),
                           "usage": [asdict(u) for u in state.get("usage") or []]}
    if state.get("doc") is not None:
        out["doc"] = dump_document(state["doc"])
    if state.get("error"):
        out["error"] = list(state["error"])
    if state.get("classification") is not None:
        out["classification"] = state["classification"].model_dump(mode="json")
    if state.get("fields") is not None:
        out["fields"] = {k: v.model_dump(mode="json") for k, v in state["fields"].items()}
    if state.get("rules") is not None:
        out["rules"] = [r.model_dump(mode="json") for r in state["rules"]]
    if state.get("golden_validation") is not None:
        out["golden_validation"] = state["golden_validation"].model_dump(mode="json")
    if state.get("triggers") is not None:
        out["triggers"] = list(state["triggers"])
    if state.get("investigation") is not None:
        out["investigation"] = state["investigation"].model_dump(mode="json")
    if state.get("routing") is not None:
        out["routing"] = state["routing"].model_dump(mode="json")
    return out


def load_state(d: dict[str, Any]) -> dict[str, Any]:
    if d.get("version") != VERSION:
        raise ValueError(f"Unsupported snapshot version {d.get('version')}")
    s: dict[str, Any] = {"path": d["path"], "record_id": d["record_id"], "timings": dict(d.get("timings") or {}),
                         "warnings": list(d.get("warnings") or []), "llm_meta": dict(d.get("llm_meta") or {}),
                         "usage": [UsageEntry(**u) for u in d.get("usage") or []]}
    if "doc" in d:
        s["doc"] = load_document(d["doc"])
    if "error" in d:
        s["error"] = tuple(d["error"])
    if "classification" in d:
        s["classification"] = Classification.model_validate(d["classification"])
    if "fields" in d:
        s["fields"] = {k: FieldResult.model_validate(v) for k, v in d["fields"].items()}
    if "rules" in d:
        s["rules"] = [RuleResult.model_validate(r) for r in d["rules"]]
    if "golden_validation" in d:
        s["golden_validation"] = GoldenValidation.model_validate(d["golden_validation"])
    if "triggers" in d:
        s["triggers"] = list(d["triggers"])
    if "investigation" in d:
        s["investigation"] = Investigation.model_validate(d["investigation"])
    if "routing" in d:
        s["routing"] = Routing.model_validate(d["routing"])
    return s
