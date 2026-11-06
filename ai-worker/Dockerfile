FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONIOENCODING=utf-8 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/app/.venv
# uv pinned by version and digest: the worker image handles every decrypted document and users' GitHub tokens.
COPY --from=ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 /uv /usr/local/bin/uv
# libGL/glib are needed by the OCR stack (opencv used by rapidocr)
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 cae
WORKDIR /app
COPY pyproject.toml uv.lock README.md ./
RUN uv sync --frozen --no-dev --no-install-project
COPY . .
RUN uv sync --frozen --no-dev && chown -R cae:cae /app
USER cae
# Pre-warm OCR models, the Laya decision model (~650 MB, CPU) and the Copilot runtime so the container starts
# without extra downloads
RUN uv run --no-sync python -c "from rapidocr import RapidOCR; RapidOCR()" \
    && uv run --no-sync python -c "from core.llm import laya_client; assert laya_client.preload(), laya_client.status()" \
    && (uv run --no-sync python -m copilot download-runtime || true)
# Weights are baked in: never call the Hugging Face Hub at runtime (works without internet egress, e.g. on AWS)
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
EXPOSE 8000
CMD ["uv", "run", "--no-sync", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
