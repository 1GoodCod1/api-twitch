/**
 * Нагрузочный тест: регистрация участников.
 *
 * Redis обязателен: ParticipantsService использует Redis для кэша участников,
 * множества giveaway:participants и счётчика eligible. Без Redis приложение не стартует.
 *
 * Запуск (нужны .env.test с DATABASE_URL и REDIS_*):
 *   npm run test:load
 * или:
 *   dotenv -e .env.test -- node --loader ts-node/esm ./test/load/participant-registration.load.ts
 *
 * Измеряет:
 * - Прямой вызов addParticipant: 500/500/1500/10000 участников, 1–2 розыгрыша
 * - Полный пайплайн (Bull → handleChatMessage → addParticipant): с разными ключевыми словами и параметрами
 *   - Ключевое слово "+" и "!join" (разные ключи для разных этапов)
 *   - 1 параметр (rules): например subOnly
 *   - Мультипараметры (rules): subOnly + excludeVip + messagesMin
 * - Скорость счётчика: как быстро растёт participant-count (опрос каждые 25 мс, время до 10/50/100 уч.)
 * - Детальная проверка (как на проде и локально): total / eligible из БД, eligible из Redis, консистентность
 * - 2 чата одновременно: один с 1 параметром, другой с мульти — оба получают одни и те же сообщения, проверка счётчиков по каждому
 * - Примерный расчёт для продакшена (40k–200k онлайна, чат "летает")
 */

import { NestFactory } from '@nestjs/core';
import { getQueueToken } from '@nestjs/bull';
import { Queue } from 'bull';
import { AppModule } from '../../src/app.module.js';
import { ParticipantsService } from '../../src/participants/participants.service.js';
import { GiveawaysService } from '../../src/giveaways/giveaways.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { CHAT_MESSAGES_QUEUE } from '../../src/twitch-chat/constants.js';
import { GiveawayType } from '@prisma/client';
import type { GiveawayRulesDto } from '../../src/giveaways/dto/create-giveaway.dto.js';

const TARGET_500 = 500;
const TARGET_1500 = 1500;
const TARGET_10000 = 10000;
const CONCURRENCY = 50; // параллельных "сообщений чата" (как в быстром чате)
const PROD_FACTOR = 2.5; // ориентир: на проде часто в 2–3 раза быстрее (сеть, Redis, БД)
const PIPELINE_TARGET = 200; // участников в этапах полного пайплайна (Bull → addParticipant)
const WAIT_PARTICIPANT_MS = 30000; // макс. ожидание набора участников в пайплайне
const WAIT_POLL_MS = 100;
const COUNTER_SAMPLE_MS = 25; // интервал опроса счётчика для замера "как быстро идёт счётчик"
const COUNTER_MILESTONES = [1, 10, 50, 100]; // пороги для отчёта "время до N участников"
const _TWO_CHATS_TARGET = 150; // участников в каждом из 2 чатов (1 параметр + мульти)
/** Меньше участников для этапов с вызовами Twitch API: при fake token каждый вызов даёт 401/таймаут (~5 с). */
const PIPELINE_MULTI_TARGET = 40; // мультипараметры и 2-й чат (мульти) — меньше, чтобы не ждать 30+ с

function formatMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} с`;
  return `${Math.round(ms)} мс`;
}

async function runLoadTest() {
  console.log('=== Нагрузочный тест: регистрация участников ===\n');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });

  const prisma = app.get(PrismaService);
  const participantsService = app.get(ParticipantsService);
  const giveawaysService = app.get(GiveawaysService);
  const streamersService = app.get(StreamersService);
  const chatQueue = app.get<Queue>(getQueueToken(CHAT_MESSAGES_QUEUE));

  const channelId = 'load-test-channel';
  let streamer = await streamersService.findByTwitchChannelId(channelId);
  if (!streamer) {
    streamer = await streamersService.create({
      twitchChannelId: channelId,
      twitchChannelName: 'Load Test',
      twitchUsername: 'loadtest',
      accessToken: 'fake',
      refreshToken: 'fake',
      tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
    });
  }
  const streamerId = streamer.id;

  const endGiveaway = async (id: string) => {
    try {
      await giveawaysService.end(id, streamerId);
    } catch {
      await prisma.giveaway.updateMany({
        where: { id, streamerId },
        data: { status: 'CANCELLED', endedAt: new Date() },
      });
    }
  };

  await prisma.giveaway.updateMany({
    where: { streamerId, status: 'ACTIVE' },
    data: { status: 'CANCELLED', endedAt: new Date() },
  });

  type GiveawayRules = {
    subOnly?: boolean;
    excludeVip?: boolean;
    excludeMod?: boolean;
    accountAgeDaysMin?: number;
    followWithinDays?: number;
    messagesMin?: number;
  };

  const createGiveaway = async (opts?: { keyword?: string; rules?: GiveawayRules }) => {
    const settings = opts?.keyword != null ? { keyword: opts.keyword } : undefined;
    const g = await giveawaysService.create(streamerId, {
      title: 'Load Test Giveaway',
      type: GiveawayType.CHAT,
      duration: 60,
      settings: settings ?? undefined,
      rules: opts?.rules as GiveawayRulesDto,
    });
    await giveawaysService.start(g.id, streamerId);
    await new Promise((r) => setTimeout(r, 200)); // дать Redis subscription зарегистрировать розыгрыш в TwitchChatService
    return g.id;
  };

  const ensureUser = async (twitchUserId: string, username: string) => {
    const u = await prisma.user.upsert({
      where: { twitchUserId },
      create: { twitchUserId, twitchUsername: username },
      update: {},
    });
    return u.id;
  };

  const registerOne = async (
    giveawayId: string,
    userId: string,
    twitchUserId: string,
    username: string,
  ) => {
    await participantsService.addParticipant(
      giveawayId,
      userId,
      twitchUserId,
      username,
      `msg-${twitchUserId}`,
      true,
    );
  };

  /** Полный пайплайн: добавить джобы в Bull с сообщением message, ждать пока участников >= targetCount. */
  const runPipelineBatch = async (
    giveawayId: string,
    message: string,
    targetCount: number,
    prefix: string,
  ): Promise<number> => {
    const start = Date.now();
    for (let i = 0; i < targetCount; i++) {
      const twitchUserId = `${prefix}-tw-${i}`;
      const username = `u${i}`;
      const userId = await ensureUser(twitchUserId, username);
      await chatQueue.add({
        userId,
        username,
        message,
        channelId,
        timestamp: new Date(),
      });
    }
    const deadline = Date.now() + WAIT_PARTICIPANT_MS;
    while (Date.now() < deadline) {
      const count = await participantsService.getParticipantCount(giveawayId);
      if (count >= targetCount) return Date.now() - start;
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
    }
    return Date.now() - start;
  };

  /** Детальная проверка счётчиков (как на проде и локально): БД total/eligible, Redis eligible. */
  const detailedVerify = async (
    giveawayId: string,
    label: string,
  ): Promise<{ total: number; eligibleDb: number; eligibleRedis: number }> => {
    const total = await participantsService.getParticipantCount(giveawayId, false);
    const eligibleDb = await participantsService.getParticipantCount(giveawayId, true);
    const eligibleRedis = await participantsService.getEligibleCountFromRedis(giveawayId);
    console.log(
      `    [${label}] total (БД): ${total}, eligible (БД): ${eligibleDb}, eligible (Redis): ${eligibleRedis}`,
    );
    if (eligibleRedis > total) {
      console.warn(
        `    [${label}] предупреждение: Redis eligible (${eligibleRedis}) > total (${total})`,
      );
    }
    if (eligibleDb > total) {
      console.warn(
        `    [${label}] предупреждение: eligible (БД) (${eligibleDb}) > total (${total})`,
      );
    }
    return { total, eligibleDb, eligibleRedis };
  };

  /**
   * Пайплайн с замером скорости счётчика: опрос каждые COUNTER_SAMPLE_MS,
   * фиксируем время до первых 1, 10, 50, 100 участников (как быстро "бежит" счётчик).
   */
  const runPipelineWithCounterSampling = async (
    giveawayId: string,
    message: string,
    targetCount: number,
    prefix: string,
  ): Promise<{ elapsedMs: number; counterReachedAt: Record<number, number> }> => {
    const start = Date.now();
    const counterReachedAt: Record<number, number> = {};
    const milestones = [...COUNTER_MILESTONES].filter((m) => m <= targetCount);
    if (targetCount > 0 && !milestones.includes(1)) milestones.unshift(1);
    milestones.sort((a, b) => a - b);

    const addPromise = (async () => {
      for (let i = 0; i < targetCount; i++) {
        const twitchUserId = `${prefix}-tw-${i}`;
        const username = `u${i}`;
        const userId = await ensureUser(twitchUserId, username);
        await chatQueue.add({
          userId,
          username,
          message,
          channelId,
          timestamp: new Date(),
        });
      }
    })();

    const pollPromise = (async () => {
      while (Date.now() - start < WAIT_PARTICIPANT_MS) {
        await new Promise((r) => setTimeout(r, COUNTER_SAMPLE_MS));
        const count = await participantsService.getParticipantCount(giveawayId);
        for (const m of milestones) {
          if (count >= m && counterReachedAt[m] == null) {
            counterReachedAt[m] = Date.now() - start;
          }
        }
        if (count >= targetCount) break;
      }
    })();

    await Promise.all([addPromise, pollPromise]);
    const elapsedMs = Date.now() - start;
    return { elapsedMs, counterReachedAt };
  };

  /**
   * 2 чата одновременно: два розыгрыша (1 параметр и мульти), одни и те же сообщения в канал.
   * Проверка счётчиков по каждому и детальная верификация.
   * timeoutMs: для чата с мультипараметрами (Twitch API) нужно больше времени при fake token.
   */
  const runTwoChatsPipeline = async (
    targetCount: number,
    timeoutMs: number = WAIT_PARTICIPANT_MS,
  ): Promise<{ giveawayId1: string; giveawayId2: string; elapsedMs: number }> => {
    const g1 = await createGiveaway({ rules: { subOnly: false } });
    const g2 = await createGiveaway({
      rules: { subOnly: true, excludeVip: true, messagesMin: 1 },
    });
    const prefix = `two-${Date.now()}`;
    const start = Date.now();
    for (let i = 0; i < targetCount; i++) {
      const twitchUserId = `${prefix}-tw-${i}`;
      const username = `u${i}`;
      const userId = await ensureUser(twitchUserId, username);
      const payload = {
        userId,
        username,
        message: 'hello',
        channelId,
        timestamp: new Date(),
      };
      await chatQueue.add(payload);
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const c1 = await participantsService.getParticipantCount(g1);
      const c2 = await participantsService.getParticipantCount(g2);
      if (c1 >= targetCount && c2 >= targetCount) break;
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
    }
    const elapsedMs = Date.now() - start;
    return { giveawayId1: g1, giveawayId2: g2, elapsedMs };
  };

  const runBatch = async (
    giveawayIds: string[],
    from: number,
    count: number,
    concurrency: number,
  ): Promise<number> => {
    const start = Date.now();
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < count; i++) {
      const n = from + i;
      const twitchUserId = `load-tw-${n}`;
      const username = `user${n}`;
      const userId = await ensureUser(twitchUserId, username);
      for (const gid of giveawayIds) {
        tasks.push(registerOne(gid, userId, twitchUserId, username));
        if (tasks.length >= concurrency) {
          await Promise.all(tasks);
          tasks.length = 0;
        }
      }
    }
    await Promise.all(tasks);
    return Date.now() - start;
  };

  const runConcurrentRegistrations = async (
    giveawayIds: string[],
    totalParticipants: number,
    concurrency: number,
  ): Promise<{ elapsedMs: number; throughput: number }> => {
    const start = Date.now();
    const prefix = `load-${Date.now()}-`;
    const userData = await Promise.all(
      Array.from({ length: totalParticipants }, async (_, i) => {
        const twitchUserId = `${prefix}tw-${i}`;
        const username = `u${i}`;
        const userId = await ensureUser(twitchUserId, username);
        return { userId, twitchUserId, username };
      }),
    );
    const totalRegistrations = totalParticipants * giveawayIds.length;
    const batchSize = concurrency;
    for (let i = 0; i < userData.length; i += batchSize) {
      const batch: Promise<void>[] = [];
      for (let j = 0; j < batchSize && i + j < userData.length; j++) {
        const { userId, twitchUserId, username } = userData[i + j];
        for (const gid of giveawayIds) {
          batch.push(registerOne(gid, userId, twitchUserId, username));
        }
      }
      await Promise.all(batch);
    }
    const elapsedMs = Date.now() - start;
    const throughput = totalRegistrations / (elapsedMs / 1000);
    return { elapsedMs, throughput };
  };

  try {
    // --- 200 участников, 1 розыгрыш ---
    console.log('Этап 1/4: 500 участников, 1 розыгрыш...');
    const g1 = await createGiveaway();
    const t500_1_start = Date.now();
    await runBatch([g1], 0, TARGET_500, CONCURRENCY);
    const t500_1_ms = Date.now() - t500_1_start;
    await participantsService.clearByGiveawayId(g1);
    await endGiveaway(g1);
    console.log('  готово:', formatMs(t500_1_ms));

    // --- 200 участников, 2 розыгрыша (каждый участник в оба) ---
    console.log('Этап 2/4: 500 участников, 2 розыгрыша...');
    const g2a = await createGiveaway();
    const g2b = await createGiveaway();
    const t500_2_start = Date.now();
    for (let i = 0; i < TARGET_500; i++) {
      const twitchUserId = `load-tw-2-${i}`;
      const username = `user2_${i}`;
      const userId = await ensureUser(twitchUserId, username);
      await registerOne(g2a, userId, twitchUserId, username);
      await registerOne(g2b, userId, twitchUserId, username);
    }
    const t500_2_ms = Date.now() - t500_2_start;
    await participantsService.clearByGiveawayId(g2a);
    await participantsService.clearByGiveawayId(g2b);
    await endGiveaway(g2a);
    await endGiveaway(g2b);
    console.log('  готово:', formatMs(t500_2_ms));

    // --- Пропускная способность: 1500 и 10000 ---
    console.log('Этап 3/4: пропускная способность 1500 участников...');
    const g3 = await createGiveaway();
    const r1500 = await runConcurrentRegistrations([g3], TARGET_1500, CONCURRENCY);
    await participantsService.clearByGiveawayId(g3);
    await endGiveaway(g3);
    console.log('  готово:', formatMs(r1500.elapsedMs), `(${r1500.throughput.toFixed(0)} уч/с)`);

    console.log('Этап 4/4: пропускная способность 10000 участников...');
    const g4 = await createGiveaway();
    const r10000 = await runConcurrentRegistrations([g4], TARGET_10000, CONCURRENCY);
    await participantsService.clearByGiveawayId(g4);
    await endGiveaway(g4);
    console.log(
      '  готово:',
      formatMs(r10000.elapsedMs),
      `(${r10000.throughput.toFixed(0)} уч/с)\n`,
    );

    // --- Полный пайплайн (Bull → handleChatMessage → addParticipant): ключевые слова и параметры ---
    console.log('Этап 5/11: пайплайн, ключевое слово "+" ...');
    const g5 = await createGiveaway({ keyword: '+' });
    const pipelineKeywordPlusMs = await runPipelineBatch(g5, '+', PIPELINE_TARGET, 'pipe-plus');
    await detailedVerify(g5, 'этап 5 (+)');
    await participantsService.clearByGiveawayId(g5);
    await endGiveaway(g5);
    console.log(
      '  готово:',
      formatMs(pipelineKeywordPlusMs),
      `(${(PIPELINE_TARGET / (pipelineKeywordPlusMs / 1000)).toFixed(0)} уч/с)\n`,
    );

    console.log('Этап 6/11: пайплайн, ключевое слово "!join" ...');
    const g6 = await createGiveaway({ keyword: '!join' });
    const pipelineKeywordJoinMs = await runPipelineBatch(g6, '!join', PIPELINE_TARGET, 'pipe-join');
    await detailedVerify(g6, 'этап 6 (!join)');
    await participantsService.clearByGiveawayId(g6);
    await endGiveaway(g6);
    console.log(
      '  готово:',
      formatMs(pipelineKeywordJoinMs),
      `(${(PIPELINE_TARGET / (pipelineKeywordJoinMs / 1000)).toFixed(0)} уч/с)\n`,
    );

    console.log('Этап 7/11: пайплайн, 1 параметр (rules: subOnly) ...');
    const g7 = await createGiveaway({ rules: { subOnly: false } });
    const pipelineOneRuleMs = await runPipelineBatch(
      g7,
      'any message',
      PIPELINE_TARGET,
      'pipe-1rule',
    );
    await detailedVerify(g7, 'этап 7 (1 параметр)');
    await participantsService.clearByGiveawayId(g7);
    await endGiveaway(g7);
    console.log(
      '  готово:',
      formatMs(pipelineOneRuleMs),
      `(${(PIPELINE_TARGET / (pipelineOneRuleMs / 1000)).toFixed(0)} уч/с)\n`,
    );

    console.log('Этап 8/11: пайплайн, мультипараметры (subOnly, excludeVip, messagesMin) ...');
    console.log(
      '  (при fake token каждый участник = 2 вызова Twitch API → 401/таймаут ~5 с; на проде с токеном и кэшем Redis быстрее)',
    );
    const g8 = await createGiveaway({
      rules: { subOnly: true, excludeVip: true, messagesMin: 1 },
    });
    const pipelineMultiRuleMs = await runPipelineBatch(
      g8,
      'hello',
      PIPELINE_MULTI_TARGET,
      'pipe-multi',
    );
    await detailedVerify(g8, 'этап 8 (мульти)');
    await participantsService.clearByGiveawayId(g8);
    await endGiveaway(g8);
    console.log(
      '  готово:',
      formatMs(pipelineMultiRuleMs),
      `(${(PIPELINE_MULTI_TARGET / (pipelineMultiRuleMs / 1000)).toFixed(0)} уч/с)\n`,
    );

    // --- Скорость счётчика: как быстро регает и идёт счётчик (время до 1, 10, 50, 100 уч.) ---
    const COUNTER_TARGET = 100;
    console.log(
      `Этап 9/11: скорость счётчика (опрос каждые ${COUNTER_SAMPLE_MS} мс), цель ${COUNTER_TARGET} уч. ...`,
    );
    const g9 = await createGiveaway({ keyword: '+' });
    const { elapsedMs: counterElapsedMs, counterReachedAt } = await runPipelineWithCounterSampling(
      g9,
      '+',
      COUNTER_TARGET,
      'counter',
    );
    console.log('  время до N участников (от старта пайплайна):');
    for (const m of COUNTER_MILESTONES) {
      if (counterReachedAt[m] != null) {
        console.log(`    ${m} уч. → ${formatMs(counterReachedAt[m])}`);
      }
    }
    await detailedVerify(g9, 'этап 9 (счётчик)');
    await participantsService.clearByGiveawayId(g9);
    await endGiveaway(g9);
    console.log('  готово:', formatMs(counterElapsedMs), '\n');

    // --- 2 чата одновременно: 1 параметр + мульти, детальная проверка по каждому ---
    console.log(
      `Этап 10/11: 2 чата (1 параметр + мульти), по ${PIPELINE_MULTI_TARGET} сообщений в оба ...`,
    );
    console.log(
      '  (чат с мультипараметрами тормозит из-за Twitch API при fake token; на проде — быстрее)',
    );
    const {
      giveawayId1: g10a,
      giveawayId2: g10b,
      elapsedMs: twoChatsMs,
    } = await runTwoChatsPipeline(PIPELINE_MULTI_TARGET, 90000); // 90 с — чат с мульти (Twitch API) при fake token обрабатывается медленно
    console.log('  детальная проверка (как на проде и локально):');
    await detailedVerify(g10a, 'чат 1 (1 параметр)');
    await detailedVerify(g10b, 'чат 2 (мульти)');
    await participantsService.clearByGiveawayId(g10a);
    await participantsService.clearByGiveawayId(g10b);
    await endGiveaway(g10a);
    await endGiveaway(g10b);
    console.log(
      '  готово:',
      formatMs(twoChatsMs),
      `(${((PIPELINE_MULTI_TARGET * 2) / (twoChatsMs / 1000)).toFixed(0)} регистраций/с в сумме)\n`,
    );

    // --- Повтор детальной проверки на прямом addParticipant (локально) ---
    console.log('Этап 11/11: детальная проверка после прямого addParticipant (1 розыгрыш) ...');
    const g11 = await createGiveaway();
    const directCount = 80;
    for (let i = 0; i < directCount; i++) {
      const twitchUserId = `verify-tw-${i}`;
      const username = `v${i}`;
      const userId = await ensureUser(twitchUserId, username);
      await registerOne(g11, userId, twitchUserId, username);
    }
    await detailedVerify(g11, 'этап 11 (прямой addParticipant)');
    await participantsService.clearByGiveawayId(g11);
    await endGiveaway(g11);
    console.log('  готово.\n');

    // --- Отчёт ---
    console.log('Результаты (локально):');
    console.log('─'.repeat(60));
    console.log(`  Прямой addParticipant: 500 (1 розыгрыш):     ${formatMs(t500_1_ms)}`);
    console.log(`  Прямой addParticipant: 500 (2 розыгрыша):    ${formatMs(t500_2_ms)}`);
    console.log(
      `  Пропускная способность 1500/10000:           ${r1500.throughput.toFixed(0)} / ${r10000.throughput.toFixed(0)} уч/с`,
    );
    console.log('  --- Пайплайн Bull → addParticipant ---');
    console.log(
      `  Ключевое слово "+":    ${formatMs(pipelineKeywordPlusMs)} (${(PIPELINE_TARGET / (pipelineKeywordPlusMs / 1000)).toFixed(0)} уч/с)`,
    );
    console.log(
      `  Ключевое слово "!join": ${formatMs(pipelineKeywordJoinMs)} (${(PIPELINE_TARGET / (pipelineKeywordJoinMs / 1000)).toFixed(0)} уч/с)`,
    );
    console.log(
      `  1 параметр (rules):    ${formatMs(pipelineOneRuleMs)} (${(PIPELINE_TARGET / (pipelineOneRuleMs / 1000)).toFixed(0)} уч/с)`,
    );
    console.log(
      `  Мультипараметры:       ${formatMs(pipelineMultiRuleMs)} (${(PIPELINE_TARGET / (pipelineMultiRuleMs / 1000)).toFixed(0)} уч/с)`,
    );
    console.log('  --- Скорость счётчика (время до N уч.) ---');
    for (const m of COUNTER_MILESTONES) {
      if (counterReachedAt[m] != null) {
        console.log(`    до ${m} уч.: ${formatMs(counterReachedAt[m])}`);
      }
    }
    console.log('  --- 2 чата (1 пар. + мульти) ---');
    console.log(`  ${PIPELINE_MULTI_TARGET} сообщений в оба: ${formatMs(twoChatsMs)}`);
    console.log('─'.repeat(60));
    console.log('\nПримерный расчёт на проде (x' + PROD_FACTOR + ' быстрее):');
    console.log(`  500 участников (1 розыгрыш):   ~${formatMs(t500_1_ms / PROD_FACTOR)}`);
    console.log(`  500 участников (2 розыгрыша):  ~${formatMs(t500_2_ms / PROD_FACTOR)}`);
    console.log(
      `  1500 уч/с на проде:            ~${(r1500.throughput * PROD_FACTOR).toFixed(0)} уч/с`,
    );
    console.log(
      `  10000 уч/с на проде:            ~${(r10000.throughput * PROD_FACTOR).toFixed(0)} уч/с`,
    );
    console.log(
      '\nЧто измерено: этапы 1–4 — прямой addParticipant; 5–8 — пайплайн с ключами/параметрами;',
    );
    console.log(
      '  9 — скорость счётчика; 10 — 2 чата одновременно; 11 — детальная проверка (БД total/eligible, Redis).',
    );
    console.log(
      'Почему мультипараметры (этапы 8, 10) долго: при fake token каждый участник = 2–3 вызова Twitch API (subOnly, excludeVip);',
    );
    console.log(
      '  запросы падают по 401 и упираются в таймаут (~5 с). На проде с реальным токеном и кэшем Redis (1 ч) — в разы быстрее.',
    );
    console.log('В проде путь: IRC → Bull → правила → addParticipant → Redis → WebSocket.');
    console.log('Для каналов 40k+ онлайна чат может давать сотни сообщений в секунду.');
    console.log('Рекомендуется: Redis и БД на проде, индексы по giveawayId/twitchUserId.');
  } finally {
    await app.close();
  }
}

runLoadTest().catch((e) => {
  console.error(e);
  process.exit(1);
});
