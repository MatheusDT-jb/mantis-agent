"""Parser registry: detect the real file type (magic bytes) and convert any supported format to a ParsedDocument."""

from __future__ import annotations

import csv
import email
import email.policy
import hashlib
import io
import json
import os
import shutil
import subprocess
import zipfile
from pathlib import Path

import filetype

from .document import Box, DocumentBuilder, ParsedDocument

MAX_BYTES = int(os.environ.get("CAE_MAX_DOCUMENT_BYTES", str(20 * 1024 * 1024)))
MAX_ZIP_ENTRIES = 200
MAX_ZIP_TOTAL = 4 * MAX_BYTES          # all entries together, uncompressed
MAX_ZIP_DEPTH = 2                      # a zip inside a zip inside a zip is refused
MAX_ZIP_RATIO = 100                    # uncompressed / compressed, per entry (zip-bomb guard)
MAX_PDF_PAGES = int(os.environ.get("CAE_MAX_PDF_PAGES", "300"))
MIN_TEXT_CHARS_PER_PAGE = 40
OCR_SCALE = 3.0

TEXT_EXT = {".txt": "TEXT", ".md": "MARKDOWN", ".markdown": "MARKDOWN", ".html": "HTML", ".htm": "HTML",
            ".xml": "XML", ".json": "JSON", ".csv": "CSV", ".tsv": "CSV"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}
LEGACY_OFFICE = {".doc", ".xls", ".ppt", ".rtf", ".odt", ".ods", ".odp"}

SUPPORTED_EXTENSIONS = sorted(
    {".pdf", ".docx", ".xlsx", ".xlsm", ".pptx", ".eml", ".msg", ".zip"} | set(TEXT_EXT) | IMAGE_EXT | LEGACY_OFFICE
)


class UnsupportedDocument(Exception):
    """Raised when a file can't be parsed. `reason` is a stable code for the exceptions report."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sniff(path: Path) -> tuple[str, str]:
    """Return (mime, kind) using magic bytes first, extension only for text formats."""
    kind = filetype.guess(str(path))
    ext = path.suffix.lower()
    if kind:
        mime = kind.mime
        if mime == "application/pdf":
            return mime, "pdf"
        if mime.startswith("image/"):
            return mime, "image"
        if "wordprocessingml" in mime:
            return mime, "docx"
        if "spreadsheetml" in mime:
            return mime, "xlsx"
        if "presentationml" in mime:
            return mime, "pptx"
        if mime == "application/zip":
            if ext in (".docx", ".xlsx", ".xlsm", ".pptx"):
                return mime, ext[1:].replace("xlsm", "xlsx")
            return mime, "zip"
        if mime in ("application/x-ole-storage", "application/msword", "application/vnd.ms-excel") or ext in LEGACY_OFFICE:
            return mime, "msg" if ext == ".msg" else "legacy"
        if mime in ("application/x-msdownload", "application/x-executable", "application/x-elf"):
            return mime, "executable"
    if ext == ".msg":
        return "application/vnd.ms-outlook", "msg"
    if ext == ".eml":
        return "message/rfc822", "eml"
    if ext in LEGACY_OFFICE:
        return "application/octet-stream", "legacy"
    if ext in TEXT_EXT:
        return f"text/{TEXT_EXT[ext].lower()}", "text"
    head = path.read_bytes()[:4096]
    try:
        head.decode("utf-8")
        return "text/plain", "text"
    except UnicodeDecodeError:
        return "application/octet-stream", "unknown"


def _mb(n: int) -> str:
    return f"{n / (1024 * 1024):.0f} MB"


def expand(path: Path, work_dir: Path, depth: int = 0) -> list[Path]:
    """Expand containers (zip, e-mail attachments). Returns the list of files to process (may include `path`)."""
    _, kind = sniff(path)
    if kind == "zip":
        if depth >= MAX_ZIP_DEPTH:
            raise UnsupportedDocument("ARCHIVE_TOO_DEEP", f"Archives nested more than {MAX_ZIP_DEPTH} levels are refused")
        out_dir = work_dir / f"{path.stem}_unzipped"
        out_dir.mkdir(parents=True, exist_ok=True)
        children: list[Path] = []
        with zipfile.ZipFile(path) as z:
            infos = [i for i in z.infolist() if not i.is_dir()]
            if len(infos) > MAX_ZIP_ENTRIES or sum(i.file_size for i in infos) > MAX_ZIP_TOTAL:
                raise UnsupportedDocument("ARCHIVE_TOO_LARGE", "Archive exceeds entry/size limits (zip-bomb guard)")
            for info in infos:
                if info.file_size > MAX_BYTES:
                    raise UnsupportedDocument("ARCHIVE_TOO_LARGE",
                                              f"{info.filename} is larger than the {_mb(MAX_BYTES)} document limit")
                if info.compress_size and info.file_size / info.compress_size > MAX_ZIP_RATIO:
                    raise UnsupportedDocument("ARCHIVE_TOO_LARGE", "Suspicious compression ratio (zip-bomb guard)")
                target = (out_dir / Path(info.filename).name)
                target.write_bytes(z.read(info))
                children.extend(expand(target, work_dir, depth + 1))
        return children
    if kind == "eml":
        msg = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
        out = [path]
        att_dir = work_dir / f"{path.stem}_attachments"
        for part in msg.iter_attachments():
            name = part.get_filename()
            if name:
                payload = part.get_payload(decode=True) or b""
                if len(payload) > MAX_BYTES:
                    raise UnsupportedDocument("ATTACHMENT_TOO_LARGE",
                                              f"Attachment {name} is larger than the {_mb(MAX_BYTES)} document limit")
                att_dir.mkdir(parents=True, exist_ok=True)
                target = att_dir / Path(name).name
                target.write_bytes(payload)
                out.extend(expand(target, work_dir, depth + 1))
        return out
    return [path]


def parse_file(path: Path, work_dir: Path) -> ParsedDocument:
    path = Path(path)
    size = path.stat().st_size
    if size == 0:
        raise UnsupportedDocument("EMPTY_FILE", "File is empty")
    if size > MAX_BYTES:
        raise UnsupportedDocument("FILE_TOO_LARGE", f"File exceeds the {_mb(MAX_BYTES)} document limit")
    mime, kind = sniff(path)
    meta = dict(path=path, file_name=path.name, sha256=sha256_of(path), mime_type=mime, size_bytes=size)
    if kind == "pdf":
        return _parse_pdf(path, work_dir, meta)
    if kind == "image":
        return _parse_image(path, work_dir, meta)
    if kind == "docx":
        return _parse_docx(path, meta)
    if kind == "xlsx":
        return _parse_xlsx(path, meta)
    if kind == "pptx":
        return _parse_pptx(path, meta)
    if kind == "eml":
        return _parse_eml(path, meta)
    if kind == "msg":
        return _parse_msg(path, meta)
    if kind == "text":
        return _parse_text(path, meta)
    if kind == "legacy":
        converted = _convert_legacy(path, work_dir)
        if converted is None:
            raise UnsupportedDocument("LEGACY_FORMAT_NO_CONVERTER",
                                      f"{path.suffix} needs LibreOffice (soffice) for conversion; not found")
        doc = parse_file(converted, work_dir)
        doc.path, doc.file_name, doc.sha256, doc.mime_type = path, path.name, meta["sha256"], mime
        doc.parser = f"libreoffice→{doc.parser}"
        return doc
    if kind == "executable":
        raise UnsupportedDocument("EXECUTABLE_REJECTED", "Executable content is never processed")
    raise UnsupportedDocument("UNSUPPORTED_TYPE", f"Unsupported or unknown file type ({mime})")


# ---------------------------------------------------------------- PDF / OCR

def _parse_pdf(path: Path, work_dir: Path, meta: dict) -> ParsedDocument:
    import pypdfium2 as pdfium

    try:
        pdf = pdfium.PdfDocument(str(path))
    except pdfium.PdfiumError as e:
        msg = str(e).lower()
        if "password" in msg:
            raise UnsupportedDocument("ENCRYPTED_PDF", "PDF is password-protected") from e
        raise UnsupportedDocument("CORRUPT_FILE", f"PDF could not be opened: {e}") from e
    if len(pdf) > MAX_PDF_PAGES:
        raise UnsupportedDocument("TOO_MANY_PAGES", f"PDF has {len(pdf)} pages; the limit is {MAX_PDF_PAGES}")
    b = DocumentBuilder()
    ocr_pages = 0
    native_pages = 0
    page_images: dict[int, Path] = {}
    for i in range(len(pdf)):
        page = pdf[i]
        pno = i + 1
        tp = page.get_textpage()
        n = tp.count_chars()
        text = tp.get_text_range() if n else ""
        if len(text.strip()) >= MIN_TEXT_CHARS_PER_PAGE:
            native_pages += 1
            _add_native_lines(b, pno, tp, text, page.get_size()[1])
        else:
            ocr_pages += 1
            img = page.render(scale=OCR_SCALE).to_pil()
            img_path = work_dir / f"{path.stem}_p{pno}.png"
            img.save(img_path)
            page_images[pno] = img_path
            _ocr_into(b, pno, img, scale=OCR_SCALE)
    if not b.lines:
        raise UnsupportedDocument("NO_TEXT", "No text could be extracted (empty or unreadable pages)")
    kind = "SCANNED_PDF" if ocr_pages and not native_pages else "NATIVE_PDF"
    parser = "pypdfium2" + ("+rapidocr" if ocr_pages else "")
    doc = b.finish(source_kind=kind, parser=parser, pages=len(pdf), **meta)
    doc.page_images = page_images
    if ocr_pages and native_pages:
        doc.warnings.append(f"{ocr_pages} page(s) OCR'd, {native_pages} native")
    return doc


def _add_native_lines(b: DocumentBuilder, pno: int, tp, text: str, page_h: float) -> None:
    def box(idx: int) -> Box | None:
        try:
            x0, y0, x1, y1 = tp.get_charbox(idx)
        except Exception:
            return None
        return (round(x0, 1), round(page_h - y1, 1), round(x1, 1), round(page_h - y0, 1))  # top-left origin

    line_chars: list[str] = []
    line_boxes: list[Box | None] = []
    for idx, ch in enumerate(text):
        if ch in "\r\n":
            if ch == "\n" and line_chars:
                _flush(b, pno, line_chars, line_boxes)
                line_chars, line_boxes = [], []
            continue
        line_chars.append(ch)
        line_boxes.append(box(idx) if not ch.isspace() else None)
    if line_chars:
        _flush(b, pno, line_chars, line_boxes)


def _flush(b: DocumentBuilder, pno: int, chars: list[str], boxes: list[Box | None]) -> None:
    text = "".join(chars)
    if not text.strip():
        return
    real = [x for x in boxes if x]
    bbox = (min(x[0] for x in real), min(x[1] for x in real), max(x[2] for x in real), max(x[3] for x in real)) if real else None
    b.add_line(pno, text, bbox=bbox, char_boxes=boxes)


_OCR_ENGINE = None


def _ocr_engine():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        import logging

        from rapidocr import RapidOCR

        logging.getLogger("RapidOCR").setLevel(logging.WARNING)
        _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def _ocr_into(b: DocumentBuilder, pno: int, img, scale: float = 1.0, reocr_below: float = 0.9) -> None:
    res = _ocr_engine()(img)
    if res is None or res.txts is None:
        return
    items = []
    for pts, txt, score in zip(res.boxes, res.txts, res.scores):
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        box_px = (min(xs), min(ys), max(xs), max(ys))
        txt, score = str(txt), float(score)
        if score < reocr_below:
            txt, score = _reocr_line(img, box_px, txt, score)
        items.append(((box_px[0] / scale, box_px[1] / scale, box_px[2] / scale, box_px[3] / scale), txt, score))
    items.sort(key=lambda it: (round(it[0][1] / 6), it[0][0]))
    for bbox, txt, score in items:
        b.add_line(pno, txt, bbox=tuple(round(v, 1) for v in bbox), ocr_conf=round(score, 4))


def _reocr_line(img, box_px, txt: str, score: float) -> tuple[str, float]:
    """Targeted second pass on a weak line: crop, upscale 2x, OCR again, keep only text inside the line band."""
    pad_x, pad_y = 20, 6
    x0, y0, x1, y1 = box_px
    crop_box = (max(0, int(x0 - pad_x)), max(0, int(y0 - pad_y)), int(x1 + pad_x), int(y1 + pad_y))
    crop = img.crop(crop_box)
    crop = crop.resize((crop.width * 2, crop.height * 2))
    res = _ocr_engine()(crop.convert("RGB"))
    if res is None or not res.txts:
        return txt, score
    band_top, band_bot = (y0 - crop_box[1]) * 2, (y1 - crop_box[1]) * 2
    kept = []
    for pts, t, s in zip(res.boxes, res.txts, res.scores):
        cy = sum(p[1] for p in pts) / len(pts)
        if band_top <= cy <= band_bot:
            kept.append((min(p[0] for p in pts), str(t), float(s)))
    if not kept:
        return txt, score
    kept.sort()
    new_txt = " ".join(t for _, t, _ in kept)
    new_score = sum(s for _, _, s in kept) / len(kept)
    return (new_txt, new_score) if new_score > score + 0.03 else (txt, score)


def _parse_image(path: Path, work_dir: Path, meta: dict) -> ParsedDocument:
    from PIL import Image, ImageSequence

    b = DocumentBuilder()
    page_images: dict[int, Path] = {}
    try:
        with Image.open(path) as im:
            for i, frame in enumerate(ImageSequence.Iterator(im)):
                rgb = frame.convert("RGB")
                img_path = work_dir / f"{path.stem}_p{i + 1}.png"
                rgb.save(img_path)
                page_images[i + 1] = img_path
                _ocr_into(b, i + 1, rgb)
    except OSError as e:
        raise UnsupportedDocument("CORRUPT_FILE", f"Image could not be decoded: {e}") from e
    if not b.lines:
        raise UnsupportedDocument("NO_TEXT", "OCR found no text in the image")
    doc = b.finish(source_kind="IMAGE", parser="rapidocr", **meta)
    doc.page_images = page_images
    return doc


# ---------------------------------------------------------------- Office / text / e-mail

def _parse_docx(path: Path, meta: dict) -> ParsedDocument:
    import docx

    d = docx.Document(str(path))
    b = DocumentBuilder()
    for p in d.paragraphs:
        if p.text.strip():
            b.add_line(1, p.text.strip())
    for t in d.tables:
        for row in t.rows:
            cells = [c.text.strip() for c in row.cells]
            if any(cells):
                b.add_line(1, " | ".join(cells))
    return b.finish(source_kind="DOCX", parser="python-docx", pages=1, **meta)


def _parse_xlsx(path: Path, meta: dict) -> ParsedDocument:
    import openpyxl

    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    b = DocumentBuilder()
    for sheet_no, ws in enumerate(wb.worksheets, start=1):
        b.add_line(sheet_no, f"[Sheet: {ws.title}]")
        for row in ws.iter_rows(values_only=True):
            cells = ["" if v is None else str(v) for v in row]
            if any(c.strip() for c in cells):
                b.add_line(sheet_no, " | ".join(cells))
    return b.finish(source_kind="XLSX", parser="openpyxl", **meta)


def _parse_pptx(path: Path, meta: dict) -> ParsedDocument:
    b = DocumentBuilder()
    with zipfile.ZipFile(path) as z:
        slides = sorted(n for n in z.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml"))
        from bs4 import BeautifulSoup

        for i, name in enumerate(slides, start=1):
            soup = BeautifulSoup(z.read(name), "xml")
            texts = [t.get_text() for t in soup.find_all("a:t")]
            b.add_text(i, "\n".join(texts))
    return b.finish(source_kind="TEXT", parser="pptx-xml", **meta)


def _decode(raw: bytes) -> str:
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _html_to_text(html: str) -> str:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "html.parser")
    for s in soup(["script", "style"]):
        s.decompose()
    return soup.get_text("\n")


def _parse_text(path: Path, meta: dict) -> ParsedDocument:
    ext = path.suffix.lower()
    raw = _decode(path.read_bytes())
    kind = TEXT_EXT.get(ext, "TEXT")
    b = DocumentBuilder()
    if kind == "HTML":
        b.add_text(1, _html_to_text(raw))
    elif kind == "CSV":
        dialect = csv.excel_tab if ext == ".tsv" else csv.Sniffer().sniff(raw[:2048], delimiters=",;\t|")
        for row in csv.reader(io.StringIO(raw), dialect):
            if any(c.strip() for c in row):
                b.add_line(1, " | ".join(c.strip() for c in row))
    elif kind == "JSON":
        try:
            b.add_text(1, json.dumps(json.loads(raw), ensure_ascii=False, indent=1))
        except json.JSONDecodeError as e:
            raise UnsupportedDocument("CORRUPT_FILE", f"Invalid JSON: {e}") from e
    else:
        b.add_text(1, raw)
    if not b.lines:
        raise UnsupportedDocument("NO_TEXT", "Document has no text")
    return b.finish(source_kind=kind, parser=f"text/{kind.lower()}", pages=1, **meta)


def _parse_eml(path: Path, meta: dict) -> ParsedDocument:
    msg = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
    b = DocumentBuilder()
    for h in ("From", "Date", "Subject"):
        if msg[h]:
            b.add_line(1, f"{h}: {msg[h]}")
    body = msg.get_body(preferencelist=("plain", "html"))
    if body is not None:
        content = body.get_content()
        b.add_text(1, _html_to_text(content) if body.get_content_subtype() == "html" else content)
    return b.finish(source_kind="EMAIL", parser="email", pages=1, **meta)


def _parse_msg(path: Path, meta: dict) -> ParsedDocument:
    import extract_msg

    m = extract_msg.Message(str(path))
    b = DocumentBuilder()
    b.add_line(1, f"Subject: {m.subject or ''}")
    b.add_text(1, m.body or "")
    m.close()
    return b.finish(source_kind="EMAIL", parser="extract-msg", pages=1, **meta)


def _convert_legacy(path: Path, work_dir: Path) -> Path | None:
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return None
    target = {".doc": "docx", ".rtf": "docx", ".odt": "docx", ".xls": "xlsx", ".ods": "xlsx",
              ".ppt": "pptx", ".odp": "pptx"}.get(path.suffix.lower(), "pdf")
    subprocess.run([soffice, "--headless", "--convert-to", target, "--outdir", str(work_dir), str(path)],
                   check=True, capture_output=True, timeout=120)
    out = work_dir / f"{path.stem}.{target}"
    return out if out.exists() else None
