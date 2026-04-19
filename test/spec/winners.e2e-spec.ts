/// <reference types="jest" />
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { type Response } from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthService } from '../../src/auth/auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { GiveawaysService } from '../../src/giveaways/giveaways.service.js';
import { ParticipantsService } from '../../src/participants/participants.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { GiveawayType } from '@prisma/client';
import { supertestApp, jsonBody } from './supertest-app.js';

/**
 * E2E: выбор победителя, список победителей.
 * Требуется тестовая БД и Redis.
 */
describe('Winners (e2e)', () => {
  let app: INestApplication;
  let accessToken: string;
  let streamerId: string;
  let giveawayId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    const authService = moduleFixture.get<AuthService>(AuthService);
    const streamersService = moduleFixture.get<StreamersService>(StreamersService);
    const giveawaysService = moduleFixture.get<GiveawaysService>(GiveawaysService);
    const participantsService = moduleFixture.get<ParticipantsService>(ParticipantsService);
    const prisma = moduleFixture.get<PrismaService>(PrismaService);

    let streamer = await streamersService.findByTwitchChannelId('e2e-winners-channel');
    if (!streamer) {
      streamer = await streamersService.create({
        twitchChannelId: 'e2e-winners-channel',
        twitchChannelName: 'E2E Winners',
        twitchUsername: 'e2ewinners',
        accessToken: 'fake',
        refreshToken: 'fake',
        tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
      });
    }
    streamerId = streamer.id;
    const loginResult = await authService.login(streamer);
    accessToken = loginResult.access_token;

    await prisma.giveaway.updateMany({
      where: { streamerId, status: 'ACTIVE' },
      data: { status: 'CANCELLED', endedAt: new Date() },
    });

    const giveaway = await giveawaysService.create(streamerId, {
      title: 'E2E Winner Giveaway',
      type: GiveawayType.CHAT,
      duration: 10,
    });
    giveawayId = giveaway.id;
    await giveawaysService.start(giveawayId, streamerId);

    const user = await prisma.user.upsert({
      where: { twitchUserId: 'e2e-winner-tw' },
      create: { twitchUserId: 'e2e-winner-tw', twitchUsername: 'e2ewinner' },
      update: {},
    });
    await participantsService.addParticipant(
      giveawayId,
      user.id,
      'e2e-winner-tw',
      'e2ewinner',
      'hello',
      true,
    );
  });

  afterAll(async () => {
    await app?.close();
  });

  const withAuth = <T extends { set(name: string, val: string): T }>(req: T) =>
    req.set('Authorization', `Bearer ${accessToken}`);
  const auth = () => {
    return {
      get: (url: string) => withAuth(supertestApp(app).get(url)),
      post: (url: string) => withAuth(supertestApp(app).post(url)),
      patch: (url: string) => withAuth(supertestApp(app).patch(url)),
      delete: (url: string) => withAuth(supertestApp(app).delete(url)),
    };
  };

  describe('выбор победителя', () => {
    it('POST /giveaways/:id/select-winner выбирает победителя', () => {
      return auth()
        .post(`/giveaways/${giveawayId}/select-winner`)
        .expect(201)
        .expect((res: Response) => {
          expect(jsonBody(res)).toHaveProperty('winnerSelectedAt');
        });
    });

    it('GET /winners/giveaway/:giveawayId возвращает победителя по розыгрышу', () => {
      return auth()
        .get(`/winners/giveaway/${giveawayId}`)
        .expect(200)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toBeDefined();
          expect(body).toHaveProperty('twitchUsername');
          expect(body).toHaveProperty('status', 'WON');
        });
    });

    it('GET /winners возвращает список победителей стримера', () => {
      return auth()
        .get('/winners')
        .expect(200)
        .expect((res: Response) => {
          expect(Array.isArray(res.body as unknown[])).toBe(true);
        });
    });
  });
});
