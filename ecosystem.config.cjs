/**
 * PM2: по умолчанию один процесс (fork). Не используйте cluster_mode / instances > 1 в одном
 * процессе без доработки: один Twitch IRC/WebSocket на инстанс, in-memory кеши и Bull workers
 * не шарятся между воркерами → дубли чата, гонки по очередям.
 *
 * Горизонтальное масштабирование: несколько контейнеров/хостов за load balancer (sticky sessions
 * для Socket.IO при необходимости), общие Redis + Postgres, отдельный воркер/процесс для IRC
 * или один «chat» инстанс — по архитектуре деплоя.
 *
 * Запуск: из каталога backend после `npm run build`:
 *   npx pm2 start ecosystem.config.cjs
 *   npx pm2 logs
 */
module.exports = {
  apps: [
    {
      name: 'twitch-giveaway-backend',
      script: 'dist/main.js',
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
