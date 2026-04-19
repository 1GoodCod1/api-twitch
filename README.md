# Twitch Giveaway Platform - Backend

Production-ready NestJS backend for Twitch Giveaway Platform.

## 🛠️ Tech Stack

- **NestJS** - Progressive Node.js framework
- **TypeScript** - Type-safe JavaScript
- **Prisma** - Next-generation ORM
- **PostgreSQL** - Relational database
- **Redis** - In-memory data store for caching and real-time features
- **WebSockets** - Real-time communication
- **Twitch API** - Integration with Twitch platform

## 📋 Prerequisites

- Node.js 18+ 
- PostgreSQL 14+
- Redis 6+

## 🚀 Getting Started

### Вариант 1: С Docker (Рекомендуется)

#### 1. Запуск с Docker Compose

```bash
# Для разработки (только базы данных)
docker-compose -f docker-compose.dev.yml up -d

# Или полный стек с бэкендом
docker-compose -f docker-compose.full.yml up -d
```

#### 2. Запуск production

```bash
# Сборка и запуск
docker-compose up -d --build

# Остановка
docker-compose down

# Остановка с удалением volumes
docker-compose down -v
```

#### 3. Логи и управление

```bash
# Просмотр логов
docker-compose logs -f backend

# Перезапуск сервиса
docker-compose restart backend

# Выполнение команд внутри контейнера
docker-compose exec backend npm run prisma:studio
```

### Вариант 2: Локальная разработка (без Docker)

#### 1. Install Dependencies

```bash
npm install
```

#### 2. Environment Setup

Создайте файл `.env` в корне `backend/` и настройте:

```bash
# Database
DATABASE_URL="postgresql://user:password@localhost:5432/twitch_giveaway?schema=public"

# Redis
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=

# JWT
JWT_SECRET=your-super-secret-jwt-key
JWT_EXPIRES_IN=7d

# Twitch OAuth
TWITCH_CLIENT_ID=your-twitch-client-id
TWITCH_CLIENT_SECRET=your-twitch-client-secret
TWITCH_REDIRECT_URI=http://localhost:3000/auth/twitch/callback

# Application
PORT=3000
NODE_ENV=development

# Frontend URL (обязательно в production для CORS и OAuth редиректов)
FRONTEND_URL=http://localhost:5173

# Twitch API
TWITCH_API_BASE_URL=https://api.twitch.tv/helix

# Admin: Twitch channel IDs (comma-separated) получают роль ADMIN в API
ADMIN_TWITCH_IDS=

# AdminJS панель (/admin): логин и сессия
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=change-me
ADMIN_SESSION_SECRET=admin-session-secret-min-32-chars
```

Скопируйте `.env.example` в `.env` и заполните значения. **В production обязательно задайте `FRONTEND_URL`** (например, `https://your-domain.com`), иначе CORS и OAuth-редиректы могут не работать.

### 3. Database Setup

```bash
# Generate Prisma Client
npm run prisma:generate

# Run migrations
npm run prisma:migrate

# (Optional) Open Prisma Studio
npm run prisma:studio
```

### 4. Run Application

```bash
# Development
npm run start:dev

# Production
npm run build
npm run start:prod
```

---

## 🐳 Docker команды

### Разработка

```bash
# Запустить только PostgreSQL и Redis
docker-compose -f docker-compose.dev.yml up -d

# Запустить полный стек (включая бэкенд)
docker-compose -f docker-compose.full.yml up -d

# Остановить
docker-compose -f docker-compose.dev.yml down
```

### Production

```bash
# Сборка и запуск
docker-compose up -d --build

# Остановка
docker-compose down

# Пересоздать контейнеры
docker-compose up -d --force-recreate

# Просмотр логов
docker-compose logs -f backend

# Выполнение Prisma команд
docker-compose exec backend npm run prisma:studio
docker-compose exec backend npm run prisma:migrate dev
```

### Очистка кэша Redis (если жрёт память после многих розыгрышей)

В разработке Redis может накапливать ключи (участники, блокировки, правила). Очистить кэш:

```bash
# Подключиться к Redis и очистить текущую БД (только кэш, не PostgreSQL!)
redis-cli FLUSHDB

# Или если Redis в Docker
docker-compose exec redis redis-cli FLUSHDB
```

После этого перезапустите бэкенд (`npm run start:dev` или `docker-compose restart backend`). Данные в PostgreSQL не затрагиваются.

### Полезные команды

```bash
# Очистка всех данных (осторожно!)
docker-compose down -v

# Пересборка образа
docker-compose build --no-cache backend

# Просмотр статуса
docker-compose ps

# Войти в контейнер
docker-compose exec backend sh
```

## 🔐 Admin panel (AdminJS)

После `npm install` и миграций админка доступна по адресу **http://localhost:3000/admin**.

- **Вход:** логин и пароль из `ADMIN_EMAIL` и `ADMIN_PASSWORD` в `.env`.
- **Роль ADMIN (API):** Twitch ID каналов из `ADMIN_TWITCH_IDS` получают роль `ADMIN` при входе через Twitch; для защищённых эндпоинтов используйте `AdminGuard`.
- **Гварды:** `JwtAuthGuard` + `StreamerGuard` на контроллерах стримера (giveaways, winners, notes, streamers, participants, twitch-chat, ai-analysis); `AdminGuard` — только для роли ADMIN.

## 📁 Project Structure

```
src/
├── admin/             # AdminJS panel (CRUD по всем моделям)
├── auth/              # Authentication (Twitch OAuth, JWT), AdminGuard, StreamerGuard
├── users/             # User management
├── streamers/         # Streamer profiles
├── giveaways/         # Giveaway management
├── rules-engine/      # Rules evaluation engine with Redis
├── participants/      # Participant management
├── winners/           # Winner management
├── notes/             # Streamer notes for winners
├── ai-analysis/       # AI anti-bot analysis
├── twitch/            # Twitch API integration
├── twitch-chat/       # Twitch chat message handling
├── websocket/         # WebSocket gateway for real-time updates
├── redis/             # Redis service
└── prisma/            # Prisma service and module
```

## 🔑 Key Features

- **Twitch OAuth Authentication** - Secure streamer authentication
- **Rules Engine** - Configurable participation rules with Redis caching
- **Real-time Updates** - WebSocket gateway for live giveaway updates
- **AI Anti-Bot Analysis** - Trust score and suspicious activity detection
- **Participant Management** - Efficient participant tracking with Redis
- **Winner Selection** - Fair random winner selection
- **Streamer Notes** - Personal notes for winners
- **Rate Limiting** - Anti-spam protection

## 📝 API Documentation

API endpoints will be available at `http://localhost:3000` once the server is running.

### Authentication Endpoints

- `GET /auth/twitch` - Initiate Twitch OAuth
- `GET /auth/twitch/callback` - Twitch OAuth callback
- `GET /auth/me` - Get current user profile
- `GET /auth/refresh` - Refresh JWT token

### Giveaway Endpoints

- `POST /giveaways` - Create new giveaway
- `GET /giveaways` - List giveaways
- `GET /giveaways/:id` - Get giveaway details
- `PATCH /giveaways/:id` - Update giveaway
- `POST /giveaways/:id/start` - Start giveaway
- `POST /giveaways/:id/end` - End giveaway
- `POST /giveaways/:id/cancel` - Cancel giveaway
- `DELETE /giveaways/:id` - Delete giveaway

## 🧪 Testing

```bash
# Unit tests
npm run test

# E2E tests
npm run test:e2e

# Test coverage
npm run test:cov
```

## 📄 License

MIT
