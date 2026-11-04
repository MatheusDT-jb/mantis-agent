"""Parsed document model shared by every parser."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

Box = tuple[float, float, float, float]


@dataclass
class Line:
    page: int
    text: str
    start: int
    end: int
    bbox: Box | None = None
    ocr_conf: float | None = None


@dataclass
class ParsedDocument:
    path: Path
    file_name: str
    sha256: str
    mime_type: str
    size_bytes: int
    source_kind: str
    parser: str
    pages: int = 0
    lines: list[Line] = field(default_factory=list)
    full_text: str = ""
    char_boxes: list[Box | None] = field(default_factory=list)
    page_images: dict[int, Path] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    @property
    def is_ocr(self) -> bool:
        return any(ln.ocr_conf is not None for ln in self.lines)

    @property
    def ocr_mean(self) -> float | None:
        confs = [ln.ocr_conf for ln in self.lines if ln.ocr_conf is not None]
        return round(sum(confs) / len(confs), 4) if confs else None

    def lines_in(self, start: int, end: int) -> list[Line]:
        return [ln for ln in self.lines if ln.start < end and ln.end > start]

    def span_bbox(self, start: int, end: int) -> Box | None:
        boxes = [b for b in self.char_boxes[start:end] if b] if self.char_boxes else []
        if not boxes:
            lines = self.lines_in(start, end)
            boxes = [ln.bbox for ln in lines if ln.bbox]
        if not boxes:
            return None
        return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


class DocumentBuilder:
    """Accumulates lines into a ParsedDocument keeping offsets/boxes aligned."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.lines: list[Line] = []
        self.char_boxes: list[Box | None] = []
        self.pos = 0
        self.pages = 0

    def add_line(self, page: int, text: str, bbox: Box | None = None, ocr_conf: float | None = None,
                 char_boxes: list[Box | None] | None = None) -> None:
        text = text.replace("\r", "").replace("\n", " ")
        start = self.pos
        self.parts.append(text + "\n")
        self.pos += len(text) + 1
        self.lines.append(Line(page=page, text=text, start=start, end=start + len(text), bbox=bbox, ocr_conf=ocr_conf))
        cb = list(char_boxes or [])
        cb = (cb + [None] * len(text))[: len(text)]
        self.char_boxes.extend(cb + [None])
        self.pages = max(self.pages, page)

    def add_text(self, page: int, text: str) -> None:
        for raw in text.splitlines():
            if raw.strip():
                self.add_line(page, raw.strip())

    def finish(self, **meta) -> ParsedDocument:
        doc = ParsedDocument(**meta)
        doc.lines = self.lines
        doc.full_text = "".join(self.parts)
        doc.char_boxes = self.char_boxes
        doc.pages = doc.pages or self.pages
        return doc
