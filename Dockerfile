FROM node:22.22.0-bookworm-slim

WORKDIR /app
COPY .npmrc package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src

ENV P0_OUTPUT_DIR=/app/.p0-runs
RUN install -d -o node -g node -m 0700 /app/.p0-runs
USER node
ENTRYPOINT ["node", "src/smoke.js"]
CMD ["qwen"]
