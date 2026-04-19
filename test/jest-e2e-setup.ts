/**
 * Загружает .env.test перед E2E тестами, чтобы приложение использовало тестовую БД и Redis.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

try {
  dotenv.config({ path: path.resolve(__dirname, '../.env.test') });
} catch {
  // dotenv может быть не установлен — тогда используются переменные из окружения
}
