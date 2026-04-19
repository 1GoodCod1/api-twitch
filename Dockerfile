# Node 22 Alpine. openssl + libc6-compat — для Prisma; без отдельного toolchain, если bcrypt тянет prebuild.
# ========== DEV ==========
FROM node:22-alpine AS dev
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma/
RUN npm install
RUN npm run debug:imports || true
COPY . .
ENV DATABASE_URL=postgresql://postgres:postgres@localhost:5432/twitch_giveaway
RUN npx prisma generate
EXPOSE 3000
CMD ["npm", "run", "start:dev"]

# ========== PROD (builder) ==========
FROM node:22-alpine AS builder
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma/
RUN npm ci
COPY . .
ENV DATABASE_URL=postgresql://postgres:postgres@localhost:5432/twitch_giveaway
RUN npx prisma generate
RUN npm run build
RUN npm prune --omit=dev

# ========== PROD (runtime) ==========
# node_modules уже с prune — не запускаем второй npm ci (не пересобираем bcrypt без gcc).
FROM node:22-alpine AS production
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
RUN addgroup -g 1001 -S nodejs && adduser -S nestjs -u 1001 -G nodejs
RUN chown -R nestjs:nodejs /app
USER nestjs
EXPOSE 3000
CMD ["node", "dist/main.js"]
