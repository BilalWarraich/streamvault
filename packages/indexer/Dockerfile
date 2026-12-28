# Build context: repository root (see docker-compose.yml).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/indexer/package.json packages/indexer/
RUN npm ci -w packages/indexer --no-audit --no-fund
COPY packages/indexer packages/indexer
RUN npm run build -w packages/indexer

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/indexer/package.json packages/indexer/
RUN npm ci -w packages/indexer --omit=dev --no-audit --no-fund

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/packages/indexer/dist ./packages/indexer/dist
COPY packages/indexer/migrations ./packages/indexer/migrations
COPY packages/indexer/package.json ./packages/indexer/
USER node
WORKDIR /app/packages/indexer
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --retries=20 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
