FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY vox_eval_sondad/sondad.mjs ./
USER node
RUN node --check sondad.mjs
# Healthy while the worker's last readiness check found Sonda ready and its
# loop is moving: --health reads the file the loop writes (no network call).
# The manager's cutover check is --check, not this status: Docker never
# restarts or replaces an unhealthy container, so a deploy while Sonda is
# briefly busy isn't rolled back by it.
HEALTHCHECK --interval=30s --timeout=10s --start-period=2m --retries=3 \
    CMD ["node", "/app/sondad.mjs", "--health"]
ENTRYPOINT ["node", "sondad.mjs"]
