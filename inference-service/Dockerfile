# CPU-only image. Works on Hugging Face Spaces (Docker SDK, free CPU) and any Docker host.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    MODEL_BUNDLE_DIR=/app/bundle PORT=7860
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app ./app
COPY tools ./tools
# The frozen bundle (model_manifest.json + *.onnx [+ parity/]) exported from Kaggle.
COPY bundle ./bundle

RUN useradd --create-home --uid 1000 appuser && chown -R appuser /app
USER appuser
EXPOSE 7860
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --workers 1"]
