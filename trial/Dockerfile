# ============================================================
#  Backend API (scripts/api.py) — Trino aggregation + Groq chatbot
#  Builds a small image that runs the always-on API server.
#  Works on Render / Railway / Fly.io / any Docker host / EC2.
#
#  Build:  docker build -t pw-orders-api .
#  Run:    docker run -p 8000:8000 \
#            -e API_ALLOWED_ORIGINS="https://your-app.vercel.app" \
#            -e GROQ_API_KEY="gsk_..." \
#            pw-orders-api
# ============================================================
# Base image pinned to an exact patch release (security review F-16). Pin it
# further by digest at deploy time:  FROM python:3.12.7-slim@sha256:<digest>
FROM python:3.12.7-slim

WORKDIR /app

# Install deps first (better layer caching). Versions are pinned exactly in
# requirements.txt.
COPY scripts/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

# Unprivileged runtime user (F-16): the API never needs root.
RUN useradd --system --uid 10001 --no-create-home app

# Backend code (dbm.py / aggregate.py / api.py). .dockerignore keeps secrets,
# credential stores, logs and data out of the build context.
COPY --chown=app:app scripts/ ./scripts/

ENV API_HOST=0.0.0.0     API_PREWARM=true     PYTHONUNBUFFERED=1

USER app

# Platforms that inject $PORT (Render/Railway) are honored automatically;
# otherwise the server listens on 8000.
EXPOSE 8000

HEALTHCHECK --interval=60s --timeout=10s --start-period=300s --retries=3   CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=8).status == 200 else 1)"

CMD ["python", "-u", "scripts/api.py"]
