# ========== BUILDER ==========
FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json ./

RUN --mount=type=cache,target=/root/.npm \
    npm ci --prefer-offline --no-audit --legacy-peer-deps

COPY prisma ./prisma
RUN npm run prisma:generate

COPY . .
RUN npm run build

# ========== DEPENDENCIES (prod + prisma CLI) ==========
FROM node:22-alpine AS dependencies

WORKDIR /app

COPY package*.json ./

RUN npm ci --omit=dev --no-audit --legacy-peer-deps && \
    npm install prisma --no-audit --legacy-peer-deps

COPY prisma ./prisma
RUN npm run prisma:generate

# ========== PRODUCTION ==========
FROM node:22-alpine AS production

RUN apk add --no-cache dumb-init ca-certificates openssl libc6-compat curl && update-ca-certificates

RUN addgroup -g 1001 -S nodejs && adduser -S nestjs -u 1001 -G nodejs

WORKDIR /app
RUN chown -R nestjs:nodejs /app

ENV NODE_OPTIONS="--use-system-ca"
ENV NODE_ENV=production

USER nestjs

COPY --chown=nestjs:nodejs --from=dependencies /app/node_modules ./node_modules
COPY --chown=nestjs:nodejs --from=builder /app/dist ./dist
COPY --chown=nestjs:nodejs --from=builder /app/prisma ./prisma
COPY --chown=nestjs:nodejs --from=builder /app/prisma.config.ts ./
COPY --chown=nestjs:nodejs package*.json ./

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/monitoring/health || exit 1

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/src/main.js"]

# ========== DEV ==========
FROM node:22-alpine AS dev

RUN apk add --no-cache openssl libc6-compat curl

WORKDIR /app

COPY package*.json ./
RUN npm install --legacy-peer-deps

COPY prisma ./prisma
RUN npm run prisma:generate

COPY . .

EXPOSE 3000

CMD ["npm", "run", "start:dev"]
