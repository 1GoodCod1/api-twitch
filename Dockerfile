# Node 25 + Debian (slim). OpenSSL нужен для Prisma schema engine.
# ========== DEV ==========
FROM node:25-slim AS dev
RUN apt-get update -y && apt-get install -y openssl libssl3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma/
RUN npm install
RUN npm run debug:imports || true
COPY . .
# Prisma 7: prisma.config.ts требует DATABASE_URL при generate (значение только для сборки)
ENV DATABASE_URL=postgresql://postgres:postgres@localhost:5432/twitch_giveaway
RUN npx prisma generate
EXPOSE 3000
CMD ["npm", "run", "start:dev"]

# ========== PROD (builder) ==========
FROM node:25-slim AS builder
RUN apt-get update -y && apt-get install -y openssl libssl3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci
COPY . .
ENV DATABASE_URL=postgresql://postgres:postgres@localhost:5432/twitch_giveaway
RUN npx prisma generate
RUN npm run build

# ========== PROD (runtime) ==========
# Один процесс на контейнер (CMD ниже). Масштабирование: replicas за LB, не NODE cluster внутри
# одного контейнера — иначе несколько IRC/WebSocket и несогласованные in-memory кеши.
FROM node:25-slim AS production
RUN apt-get update -y && apt-get install -y openssl libssl3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci --only=production && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nestjs
RUN chown -R nestjs:nodejs /app
USER nestjs
EXPOSE 3000
CMD ["node", "dist/main.js"]
