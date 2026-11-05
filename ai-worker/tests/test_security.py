"""Security hardening in the worker (planning/10 S0 + S1): size limits, zip-bomb guards, temp cleanup, internal key."""
import asyncio
import base64
import io
import tempfile
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException

from app import main
from core.parsing import registry
from core.parsing.registry import UnsupportedDocument, expand, parse_file


def _zip(entries: dict[str, bytes], compression=zipfile.ZIP_STORED) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression) as z:
        for name, data in entries.items():
            z.writestr(name, data)
    return buf.getvalue()


def test_document_over_the_limit_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setattr(registry, "MAX_BYTES", 10)
    f = tmp_path / "a.txt"
    f.write_bytes(b"x" * 11)
    with pytest.raises(UnsupportedDocument) as e:
        parse_file(f, tmp_path)
    assert e.value.reason == "FILE_TOO_LARGE"


def test_document_at_the_limit_is_accepted(tmp_path, monkeypatch):
    monkeypatch.setattr(registry, "MAX_BYTES", 64)
    f = tmp_path / "a.txt"
    f.write_bytes(b"AVISO AOS ACIONISTAS dividendos " + b"x" * 32)
    assert f.stat().st_size == 64
    assert parse_file(f, tmp_path).full_text


def test_nested_zip_depth_is_limited(tmp_path):
    inner = _zip({"n.txt": b"hello"})
    middle = _zip({"inner.zip": inner})
    outer = tmp_path / "outer.zip"
    outer.write_bytes(_zip({"middle.zip": middle}))
    with pytest.raises(UnsupportedDocument) as e:
        expand(outer, tmp_path)
    assert e.value.reason == "ARCHIVE_TOO_DEEP"


def test_one_level_of_nesting_is_fine(tmp_path):
    outer = tmp_path / "outer.zip"
    outer.write_bytes(_zip({"inner.zip": _zip({"n.txt": b"hello"})}))
    assert [p.name for p in expand(outer, tmp_path)] == ["n.txt"]


def test_zip_bomb_ratio_is_refused(tmp_path):
    bomb = tmp_path / "bomb.zip"
    bomb.write_bytes(_zip({"zeros.txt": b"\0" * 2_000_000}, zipfile.ZIP_DEFLATED))
    with pytest.raises(UnsupportedDocument) as e:
        expand(bomb, tmp_path)
    assert e.value.reason == "ARCHIVE_TOO_LARGE"


def test_zip_entry_over_the_document_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(registry, "MAX_BYTES", 100)
    z = tmp_path / "big.zip"
    z.write_bytes(_zip({"big.txt": b"x" * 101}))
    with pytest.raises(UnsupportedDocument) as e:
        expand(z, tmp_path)
    assert e.value.reason == "ARCHIVE_TOO_LARGE"


def test_pdf_page_limit(tmp_path, monkeypatch):
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument.new()
    for _ in range(3):
        pdf.new_page(200, 200)
    path = tmp_path / "pages.pdf"
    pdf.save(str(path))
    monkeypatch.setattr(registry, "MAX_PDF_PAGES", 2)
    with pytest.raises(UnsupportedDocument) as e:
        parse_file(path, tmp_path)
    assert e.value.reason == "TOO_MANY_PAGES"


def test_preview_checks_the_size_before_decoding(monkeypatch):
    monkeypatch.setattr(main, "MAX_DOCUMENT_BYTES", 30)
    req = main.PreviewRequest(file_name="a.txt", content_b64=base64.b64encode(b"x" * 60).decode())
    with pytest.raises(HTTPException) as e:
        asyncio.run(main.preview(req, main.INTERNAL_KEY))
    assert e.value.status_code == 413


def test_internal_key_is_compared_and_required():
    with pytest.raises(HTTPException):
        main._auth(None)
    with pytest.raises(HTTPException):
        main._auth("dev-internal-key" if main.INTERNAL_KEY != "dev-internal-key" else "wrong")
    main._auth(main.INTERNAL_KEY)


def test_run_temp_folder_is_removed_even_when_the_run_fails(monkeypatch):
    run_id = "tempcleanup-test-run"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(404)  # document download fails → the run fails
        return httpx.Response(200, json={})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, "AsyncClient", lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw))
    req = main.RunRequest(run_id=run_id, documents=[main.DocumentRef(id="d1", file_name="a.pdf", url="/internal/documents/d1/content")],
                          golden_csv="emissor,cnpj,isin,ticker,classe,status\n", callback_url="http://backend")
    asyncio.run(main._execute_run(req, None))
    leftovers = [p for p in Path(tempfile.gettempdir()).glob(f"cae_in_{run_id}_*")]
    assert leftovers == []
