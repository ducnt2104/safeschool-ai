# ==================== STAGE 1: BUILDER ====================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install native build dependencies and Rust stable toolchain
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    build-essential \
    pkg-config \
    python3 \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
  | sh -s -- -y --profile minimal --default-toolchain stable \
  && rustc --version \
  && cargo --version

# Install Node.js dependencies (including sharp prebuilts and tailwindcss for build:css)
COPY package*.json ./
RUN npm ci

# Compile Rust N-API native core module
COPY native_core ./native_core
RUN cd native_core && cargo build --release && cd .. && node native_core/build.js

# ==================== STAGE 2: RUNNER ====================
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

# Install native Tesseract OCR + Vietnamese/English language packs (fast native CLI + zero network)
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr \
    tesseract-ocr-vie \
    tesseract-ocr-eng \
  && rm -rf /var/lib/apt/lists/*

# Copy runtime dependencies and compiled Rust native addon with non-root ownership
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/native_core/safeschool_native.node ./native_core/safeschool_native.node
COPY --from=builder --chown=node:node /app/native_core/index.js ./native_core/index.js

# Copy application source and offline OCR assets
COPY --chown=node:node package.json tailwind.config.js database.js server.js ./
COPY --chown=node:node assets ./assets
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

# Build minified Tailwind CSS bundle and drop to non-root node user
RUN npm run build:css && chown node:node /app/public/tailwind.css

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
