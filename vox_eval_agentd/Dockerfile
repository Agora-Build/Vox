# vox_eval_agentd — Vox Evaluation Agent Daemon + Auth Session Broker
#
# One Dockerfile, three stages:
#   base   — shared: Ubuntu + Node + Chromium deps + aeval + Playwright + aeval-data
#   broker — FROM base: auth-session-broker.js only  (published as vox-auth-session-broker)
#   daemon — FROM base: vox-agentd.js  (published as vox-eval-agentd)
#
# `daemon` is the LAST stage, so it is the default --target:
#   docker build -f vox_eval_agentd/Dockerfile -t vox_eval_agentd .                            # → daemon
#   docker build --target broker -f vox_eval_agentd/Dockerfile -t vox-auth-session-broker .    # → broker
#
# Base: Ubuntu 24.04 (GLIBC 2.39) — required by aeval's bundled Python runtime.
# Chromium: Puppeteer/Playwright download their own (Ubuntu 24.04 only offers snap Chromium).

# ============================================================================
# Stage: base — everything both roles share (~all the image weight)
# ============================================================================
FROM ubuntu:24.04 AS base

# Prevent interactive prompts during apt install
ENV DEBIAN_FRONTEND=noninteractive

# Install Node.js 22 and Chromium system dependencies (browser binaries downloaded per-target)
RUN apt-get update && apt-get install -y \
    curl \
    ca-certificates \
    gnupg \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
       | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
       > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y \
    nodejs \
    fonts-ipafont-gothic \
    fonts-wqy-zenhei \
    fonts-thai-tlwg \
    fonts-kacst \
    fonts-freefont-ttf \
    libxss1 \
    libxtst6 \
    libnss3 \
    libatk-bridge2.0-0 \
    libdrm2 \
    libxkbcommon0 \
    libgbm1 \
    libasound2t64 \
    libxdamage1 \
    libxrandr2 \
    libxcomposite1 \
    libxfixes3 \
    libcups2t64 \
    libpango-1.0-0 \
    libcairo2 \
    libatspi2.0-0t64 \
    libsndfile1 \
    ffmpeg \
    alsa-utils \
    libportaudio2 \
    wget \
    zip \
    util-linux \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# --- aeval framework ---
# Download aeval binary from GitHub Release (multi-platform)
# aeval >=0.4 defaults to virtual-soundcard audio I/O: the HOST must load the
# snd-aloop kernel module as card "VirtualAudio" (a container cannot modprobe)
# and the daemon container must run with BOTH --device /dev/snd AND
# --security-opt systempaths=unconfined — Docker masks /proc/asound by
# default and aeval resolves the card ID by reading it. The broker target
# never does audio I/O (setup:account only) and needs none of this.
ARG TARGETARCH
ARG AEVAL_VERSION=v0.5.6
# Override the matching checksum too when selecting a different release.
ARG AEVAL_SHA256_X86_64=40eb20656618e778d392d440b998cb3fa13dc13c32a6082b61c5b8b21c760a7f
ARG AEVAL_SHA256_ARM64=71be9c35f9bbbf5c21af9fe15bfcf5f0ad4fead40ef45f456f7ef5d1f99e379e
RUN case "${TARGETARCH}" in \
      arm64) ARCH=arm64; SHA256="${AEVAL_SHA256_ARM64}" ;; \
      amd64|"") ARCH=x86_64; SHA256="${AEVAL_SHA256_X86_64}" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    if [ "${AEVAL_VERSION}" = "latest" ]; then \
      DOWNLOAD_URL="https://github.com/Agora-Build/aeval/releases/latest/download/aeval-linux-${ARCH}"; \
    else \
      DOWNLOAD_URL="https://github.com/Agora-Build/aeval/releases/download/${AEVAL_VERSION}/aeval-linux-${ARCH}"; \
    fi && \
    echo "Downloading aeval from ${DOWNLOAD_URL}" && \
    curl -fSL -o /usr/local/bin/aeval "${DOWNLOAD_URL}" && \
    printf '%s  %s\n' "${SHA256}" /usr/local/bin/aeval | sha256sum --check --status && \
    chmod +x /usr/local/bin/aeval

# Install Playwright Chromium for aeval (Python Playwright 1.57.x = chromium-1200)
# aeval is a bundled Python binary that expects browsers at /root/.cache/ms-playwright/
RUN apt-get update && apt-get install -y python3-pip --no-install-recommends \
    && pip3 install --break-system-packages playwright==1.57.0 \
    && playwright install chromium \
    && pip3 uninstall -y playwright --break-system-packages \
    && apt-get purge -y python3-pip && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

# Copy aeval runtime data from submodule: config/, examples/, corpus/
COPY vox_eval_agentd/aeval-data/ /app/aeval-data/

# Build metadata (injected at build time via --build-arg), shared by both targets
ARG BUILD_TAG=dev
ARG BUILD_DATE=unknown
ARG AEVAL_DATA_COMMIT=unknown
ARG AEVAL_DATA_DATE=unknown
ENV BUILD_TAG=${BUILD_TAG}
ENV BUILD_DATE=${BUILD_DATE}
ENV AEVAL_DATA_COMMIT=${AEVAL_DATA_COMMIT}
ENV AEVAL_DATA_DATE=${AEVAL_DATA_DATE}

# Both roles drive Chromium headless by default
ENV HEADLESS=true

# ============================================================================
# Stage: broker — trusted login sidecar (published as vox-auth-session-broker)
# Lean tip: auth-session-broker.js only. No daemon code,
# no node_modules at runtime. The two shared/ modules it imports are COPYed in
# and bundled by esbuild; nothing else from shared/ is present.
# ============================================================================
FROM base AS broker
WORKDIR /app

COPY vox_eval_agentd/auth-session-broker.ts /app/
COPY vox_eval_agentd/account-checkpoints.ts vox_eval_agentd/account-workspace.ts /app/
COPY shared/account-session-protocol.ts shared/account-session-setup.ts shared/placeholders.ts shared/secrets.ts /shared/
COPY vox_eval_agentd/browser-control.ts /app/
COPY shared/browser-assistance.ts /shared/browser-assistance.ts
COPY shared/browser-assistance-timeout.ts /shared/browser-assistance-timeout.ts
COPY vox_eval_agentd/aeval-output.ts /app/
COPY shared/credentials.ts /shared/credentials.ts
COPY shared/mint-timeout.ts /shared/mint-timeout.ts
COPY vox_eval_agentd/package.json /app/

# Bundle shared protocol validation as well as the private socket client.
# No --external for Node builtins: --platform=node already marks every builtin
# external, which is why crypto/string_decoder resolve without being listed. A
# partial enumeration reads as authoritative and invites someone to diagnose a
# future missing builtin as a build break. @aws-sdk/client-s3 stays — it is NOT
# a builtin, and the flag keeps a transitive import from pulling it in.
RUN npm install \
    && NODE_PATH=/app/node_modules npx esbuild auth-session-broker.ts --bundle --platform=node --format=esm --outfile=auth-session-broker.js \
       --external:@aws-sdk/client-s3 \
    && rm -rf node_modules

EXPOSE 8200

# Run the auth session broker
CMD ["node", "auth-session-broker.js"]

# ============================================================================
# Stage: rest-broker — trusted HTTP execution sidecar (published as
# vox-rest-broker; design 2026-09-21 §5). Node builtins only — no browser, no
# aeval, no shared/ modules; esbuild bundles the single source file.
#   docker build --target rest-broker -f vox_eval_agentd/Dockerfile -t vox-rest-broker .
# ============================================================================
FROM base AS rest-broker
WORKDIR /app

COPY vox_rest_broker/rest-broker.ts /app/
COPY vox_eval_agentd/package.json /app/

RUN npm install \
    && npx esbuild rest-broker.ts --bundle --platform=node --format=esm --outfile=rest-broker.js \
    && rm -rf node_modules

EXPOSE 8300

CMD ["node", "rest-broker.js"]

# ============================================================================
# Stage: daemon — eval-agent daemon (published as vox-eval-agentd)
# LAST stage → the default --target. Current image content, minus the broker.
# ============================================================================
FROM base AS daemon
WORKDIR /app

# --- vox integration files ---
COPY vox_eval_agentd/scenarios/ /app/scenarios/
COPY vox_eval_agentd/analysis-presets/ /app/analysis-presets/
COPY vox_eval_agentd/assets/ /app/assets/
COPY vox_eval_agentd/vox-agentd.ts /app/
COPY vox_eval_agentd/account-checkpoints.ts vox_eval_agentd/account-workspace.ts vox_eval_agentd/account-session-runtime.ts /app/
COPY shared/account-session-protocol.ts shared/account-session-setup.ts /shared/
COPY vox_eval_agentd/browser-control.ts /app/
COPY vox_eval_agentd/browser-bridge.ts /app/
COPY shared/browser-assistance.ts /shared/browser-assistance.ts
COPY shared/browser-assistance-timeout.ts /shared/browser-assistance-timeout.ts
COPY shared/mint-timeout.ts /shared/mint-timeout.ts
COPY vox_eval_agentd/session-inject.ts /app/
COPY vox_eval_agentd/chunking.ts /app/
COPY vox_eval_agentd/recording-analysis.ts /app/
COPY vox_eval_agentd/aeval-output.ts /app/
COPY vox_eval_agentd/dialf-client.ts /app/
COPY vox_eval_agentd/phone-eval.ts /app/
COPY vox_eval_agentd/placeholders.ts /app/
COPY vox_eval_agentd/analyze-upload.ts /app/
COPY vox_eval_agentd/job-pick.ts /app/
COPY vox_eval_agentd/result-defaults.ts /app/
COPY vox_eval_agentd/net-errors.ts /app/
COPY vox_eval_agentd/link-type.ts /app/
COPY vox_eval_agentd/net-signals.ts /app/
COPY vox_eval_agentd/network-events.ts /app/
COPY vox_eval_agentd/network-observer.ts /app/
COPY vox_eval_agentd/host-resource-observer.ts /app/
COPY vox_eval_agentd/host-resource-monitor.ts /app/
COPY vox_eval_agentd/package.json /app/
COPY shared/secrets.ts /shared/secrets.ts
COPY shared/credentials.ts /shared/credentials.ts
COPY shared/metrics.ts /shared/metrics.ts
COPY shared/steps.ts /shared/steps.ts
COPY shared/placeholders.ts /shared/placeholders.ts
COPY shared/wav.ts /shared/wav.ts
COPY shared/tags.ts /shared/tags.ts
COPY shared/network-event-protocol.ts /shared/network-event-protocol.ts
COPY shared/host-resources.ts /shared/host-resources.ts
COPY shared/recording-analysis.ts /shared/recording-analysis.ts

# Install daemon dependencies (esbuild for TS compilation)
RUN npm install

# Compile daemon TS → JS
# As in the broker stage: --platform=node externalizes every Node builtin, so
# listing them was decorative. @aws-sdk/client-s3 is NOT a builtin and stays.
RUN NODE_PATH=/app/node_modules npx esbuild vox-agentd.ts --bundle --platform=node --format=esm --outfile=vox-agentd.js \
    --external:@aws-sdk/client-s3 --external:ws

# Daemon runtime env (overridden at runtime)
ENV VOX_SERVER=http://localhost:5000
ENV EVAL_FRAMEWORK=aeval

# Unified output directory: aeval writes /app/aeval-data/output by default;
# symlink it to /app/output so sessions always land in one place.
RUN mkdir -p /app/output \
 && ln -sfn /app/output /app/aeval-data/output
VOLUME /app/output
EXPOSE 8099

# Run the daemon
CMD ["node", "vox-agentd.js"]
