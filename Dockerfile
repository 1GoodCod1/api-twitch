# Node 22 Alpine with security hardening
# openssl + libc6-compat for Prisma; bcrypt uses prebuild
# ========== DEV ==========
FROM node:22-alpine AS dev
RUN apk add --no-cache openssl libc6-compat curl
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY prisma ./prisma/
RUN npm install
COPY . .
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1
CMD ["npm", "run", "start:dev"]

# ========== PROD (builder) ==========
FROM node:22-alpine AS builder
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app
# Cache dependencies layer separately for better Docker layer reuse
COPY package.json package-lock.json ./
RUN npm install --legacy-peer-deps
COPY prisma ./prisma/
RUN npx prisma generate
COPY . .
RUN npm run build
# Prune dev dependencies - no rebuild of bcrypt required
RUN npm prune --omit=dev

# ========== PROD (runtime) ==========
FROM node:22-alpine AS production
RUN apk add --no-cache openssl libc6-compat curl
WORKDIR /app

# Copy artifacts from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY package.json ./

# Security: create non-root user
RUN addgroup -g 1001 -S nodejs && adduser -S nestjs -u 1001 -G nodejs
RUN chown -R nestjs:nodejs /app

# Switch to non-root user
USER nestjs

EXPOSE 3000

# Health check for container orchestration
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1

# Run Node.js directly (exec form - signals handled properly)
CMD ["node", "dist/src/main.js"]
