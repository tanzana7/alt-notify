FROM node:24-bookworm-slim AS builder

WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist

RUN groupadd --system app && useradd --system --gid app app \
  && mkdir -p /app/data \
  && chown -R app:app /app
USER app

CMD ["node", "dist/src/index.js"]
