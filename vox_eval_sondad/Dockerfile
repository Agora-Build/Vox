FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY vox_eval_sondad/sondad.mjs ./
USER node
RUN node --check sondad.mjs
ENTRYPOINT ["node", "sondad.mjs"]
