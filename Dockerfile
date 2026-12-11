FROM node:22.22.0-bookworm-slim AS dependencies

WORKDIR /app
COPY .npmrc package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM dependencies AS project-runtime
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

FROM project-runtime AS web
COPY app ./app
COPY src ./src
COPY next.config.mjs ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build:web && install -d -o node -g node -m 0700 /app/.p1-data /app/.p1-artifacts
ENV NODE_ENV=production P1_DATA_DIR=/app/.p1-data
USER node
EXPOSE 3000
ENTRYPOINT ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]

FROM project-runtime AS workbench-worker
COPY src ./src
COPY skills ./skills
RUN install -d -o node -g node -m 0700 /app/.p1-data /app/.p1-artifacts
ENV NODE_ENV=production P1_DATA_DIR=/app/.p1-data
USER node
ENTRYPOINT ["node", "src/orchestrator/run-worker.js"]

FROM dependencies AS pi-worker
COPY src ./src
COPY scripts/smoke.mjs ./scripts/smoke.mjs

ENV P0_OUTPUT_DIR=/app/.p0-runs
RUN install -d -o node -g node -m 0700 /app/.p0-runs
USER node
ENTRYPOINT ["node", "scripts/smoke.mjs"]
CMD ["qwen"]
