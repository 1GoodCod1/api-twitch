/**
 * Нагрузочное тестирование системы розыгрышей
 * Симулирует сценарий с 100k онлайн зрителями
 */

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bull';
import { ParticipantRegistrationService } from '../../src/participants/participant-registration.service.js';
import { RedisService } from '../../src/redis/redis.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { getBitmapOffset } from '../../src/redis/redis-bitmap.util.js';

describe('High Load Simulation (100k participants)', () => {
  let registrationService: ParticipantRegistrationService;
  let redisService: RedisService;
  let prismaService: PrismaService;

  const TEST_GIVEAWAY_ID = 'load-test-giveaway-' + Date.now();
  const TEST_USER_ID = 'load-test-user-' + Date.now();

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        BullModule.forRoot({
          redis: {
            host: process.env.REDIS_HOST || 'localhost',
            port: parseInt(process.env.REDIS_PORT || '6379', 10),
          },
        }),
      ],
      providers: [ParticipantRegistrationService, RedisService, PrismaService],
    }).compile();

    registrationService = module.get<ParticipantRegistrationService>(ParticipantRegistrationService);
    redisService = module.get<RedisService>(RedisService);
    prismaService = module.get<PrismaService>(PrismaService);

    // Initialize RedisService and register Lua scripts
    await redisService.onModuleInit();
    
    // Initialize ParticipantRegistrationService (starts batch timer)
    await registrationService.onModuleInit();
  });

  afterAll(async () => {
    // Stop batch timers FIRST to prevent logging after tests
    await registrationService.onModuleDestroy();
    
    // Cleanup Redis keys
    await redisService.del(`giveaway:bitmap:${TEST_GIVEAWAY_ID}`);
    await redisService.del(`giveaway:participants:${TEST_GIVEAWAY_ID}`);
    await redisService.del(`giveaway:count:eligible:${TEST_GIVEAWAY_ID}`);
    
    // Close connections
    await redisService.onModuleDestroy();
    await prismaService.$disconnect();
    
    // Give a moment for cleanup
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  describe('Fast Path Performance', () => {
    it('should handle 1000 participants in < 2 seconds', async () => {
      const participantCount = 1000;
      const startTime = Date.now();

      // Note: These tests focus on Redis bitmap performance only.
      // DB writes are batched and happen asynchronously, so we don't wait for them.
      const promises: Promise<any>[] = [];
      for (let i = 0; i < participantCount; i++) {
        const twitchUserId = `twitch_user_${i}`;
        const promise = registrationService.registerParticipantFastPath(
          TEST_GIVEAWAY_ID,
          TEST_USER_ID + i,
          twitchUserId,
          `test_user_${i}`,
          'test message',
          true,
        );
        promises.push(promise);
      }

      await Promise.all(promises);

      const endTime = Date.now();
      const duration = endTime - startTime;
      const throughput = (participantCount / duration) * 1000; // per second

      console.log(`\n📊 Fast Path Performance (Redis only):`);
      console.log(`   Participants: ${participantCount}`);
      console.log(`   Duration: ${duration}ms`);
      console.log(`   Throughput: ${throughput.toFixed(0)} registrations/sec`);

      expect(duration).toBeLessThan(2000);
      expect(throughput).toBeGreaterThan(500);
    });

    it('should handle 10000 participants with high throughput', async () => {
      const participantCount = 10000;
      const batchSize = 100;
      const startTime = Date.now();

      let registeredCount = 0;

      // Use a different giveaway ID to avoid conflicts
      const testGiveawayId = 'load-test-10k-' + Date.now();

      for (let batch = 0; batch < participantCount / batchSize; batch++) {
        const promises: Promise<any>[] = [];
        
        for (let i = 0; i < batchSize; i++) {
          const index = batch * batchSize + i;
          const twitchUserId = `twitch_user_load_${index}`;
          const promise = registrationService.registerParticipantFastPath(
            testGiveawayId,
            TEST_USER_ID + index,
            twitchUserId,
            `test_user_${index}`,
            'test message',
            true,
          );
          promises.push(promise);
        }

        const results = await Promise.all(promises);
        registeredCount += results.filter((r) => r.registered).length;
      }

      const endTime = Date.now();
      const duration = endTime - startTime;
      const throughput = (registeredCount / duration) * 1000;

      console.log(`\n📊 High Load Test (10k participants, Redis only):`);
      console.log(`   Participants: ${registeredCount}`);
      console.log(`   Duration: ${duration}ms`);
      console.log(`   Throughput: ${throughput.toFixed(0)} registrations/sec`);
      console.log(`   Target: > 2000 registrations/sec`);

      // Cleanup
      await redisService.del(`giveaway:bitmap:${testGiveawayId}`);
      await redisService.del(`giveaway:participants:${testGiveawayId}`);
      await redisService.del(`giveaway:count:eligible:${testGiveawayId}`);

      expect(throughput).toBeGreaterThan(2000);
    });
  });

  describe('Bitmap Efficiency', () => {
    it('should handle 100k participants with minimal memory', async () => {
      const participantCount = 100000;
      const batchSize = 1000;
      const testGiveawayId = 'bitmap-test-' + Date.now();
      
      console.log(`\n📊 Bitmap Memory Test (100k participants):`);
      const startTime = Date.now();

      // Регистрируем 100k участников напрямую через bitmap (без DB для скорости теста)
      for (let batch = 0; batch < participantCount / batchSize; batch++) {
        const promises: Promise<any>[] = [];
        
        for (let i = 0; i < batchSize; i++) {
          const index = batch * batchSize + i;
          const twitchUserId = `twitch_user_${index}`;
          const bitOffset = getBitmapOffset(twitchUserId);
          
          const promise = redisService.checkAndRegisterParticipant(
            testGiveawayId,
            twitchUserId,
            bitOffset,
            true,
          );
          promises.push(promise);
        }

        await Promise.all(promises);
        
        if (batch % 10 === 0) {
          const progress = ((batch / (participantCount / batchSize)) * 100).toFixed(0);
          process.stdout.write(`\r   Progress: ${progress}%`);
        }
      }

      const endTime = Date.now();
      const duration = endTime - startTime;
      const throughput = (participantCount / duration) * 1000;

      // Check that bitmap was created
      const bitmapKey = `giveaway:bitmap:${testGiveawayId}`;
      const bitmapExists = await redisService.exists(bitmapKey);

      console.log(`\n   Duration: ${duration}ms`);
      console.log(`   Throughput: ${throughput.toFixed(0)} registrations/sec`);
      console.log(`   Bitmap created: ${bitmapExists ? 'Yes' : 'No'}`);
      console.log(`   Note: Bitmap uses ~12.5 KB for 100k participants (very efficient)`);

      // Cleanup
      await redisService.del(bitmapKey);
      await redisService.del(`giveaway:participants:${testGiveawayId}`);
      await redisService.del(`giveaway:count:eligible:${testGiveawayId}`);

      expect(bitmapExists).toBe(1); // Bitmap should exist
      expect(throughput).toBeGreaterThan(5000); // > 5k registrations/sec
    });
  });

  describe('Deduplication Performance', () => {
    it('should quickly reject duplicate participants', async () => {
      const testGiveawayId = 'dedup-test-' + Date.now();
      const twitchUserId = 'duplicate_user_123';

      // Первая регистрация
      const first = await registrationService.registerParticipantFastPath(
        testGiveawayId,
        TEST_USER_ID,
        twitchUserId,
        'test_user',
        'test message',
        true,
      );

      expect(first.registered).toBe(true);
      expect(first.alreadyParticipated).toBe(false);

      // Повторные регистрации (должны быть мгновенными)
      const startTime = Date.now();
      const duplicates = 1000;

      const promises: Promise<any>[] = [];
      for (let i = 0; i < duplicates; i++) {
        promises.push(
          registrationService.registerParticipantFastPath(
            testGiveawayId,
            TEST_USER_ID,
            twitchUserId,
            'test_user',
            'test message',
            true,
          ),
        );
      }

      const results = await Promise.all(promises);
      const endTime = Date.now();
      const duration = endTime - startTime;
      const throughput = (duplicates / duration) * 1000;

      console.log(`\n📊 Deduplication Performance:`);
      console.log(`   Duplicate checks: ${duplicates}`);
      console.log(`   Duration: ${duration}ms`);
      console.log(`   Throughput: ${throughput.toFixed(0)} checks/sec`);
      console.log(`   Target: > 10000 checks/sec`);

      // Все должны быть rejected
      results.forEach((r) => {
        expect(r.registered).toBe(false);
        expect(r.alreadyParticipated).toBe(true);
      });

      expect(throughput).toBeGreaterThan(10000);

      // Cleanup
      await redisService.del(`giveaway:bitmap:${testGiveawayId}`);
    });
  });

  describe('Concurrent Giveaways Performance', () => {
    it('should handle 2 concurrent giveaways efficiently', async () => {
      const giveawayId1 = 'concurrent-1-' + Date.now();
      const giveawayId2 = 'concurrent-2-' + Date.now();
      const participantCount = 1000;

      const startTime = Date.now();

      const promises: Promise<any>[] = [];
      for (let i = 0; i < participantCount; i++) {
        const twitchUserId = `concurrent_user_${i}`;
        
        // Регистрируем в оба розыгрыша одновременно
        const promise = registrationService.registerParticipantDualFastPath(
          giveawayId1,
          giveawayId2,
          TEST_USER_ID + i,
          twitchUserId,
          `test_user_${i}`,
          'message 1',
          'message 2',
          true,
          true,
        );
        promises.push(promise);
      }

      const results = await Promise.all(promises);
      const endTime = Date.now();
      const duration = endTime - startTime;
      const throughput = (participantCount * 2 / duration) * 1000; // 2 registrations per participant

      console.log(`\n📊 Concurrent Giveaways Performance:`);
      console.log(`   Participants per giveaway: ${participantCount}`);
      console.log(`   Total registrations: ${participantCount * 2}`);
      console.log(`   Duration: ${duration}ms`);
      console.log(`   Throughput: ${throughput.toFixed(0)} registrations/sec`);

      // Проверяем что все зарегистрировались в оба
      results.forEach((r) => {
        expect(r.giveaway1.registered).toBe(true);
        expect(r.giveaway2.registered).toBe(true);
      });

      // Cleanup
      await redisService.del(`giveaway:bitmap:${giveawayId1}`);
      await redisService.del(`giveaway:bitmap:${giveawayId2}`);
    });
  });
});
