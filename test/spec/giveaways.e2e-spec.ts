/// <reference types="jest" />
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { type Response } from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthService } from '../../src/auth/auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { GiveawayType } from '@prisma/client';
import { supertestApp, jsonBody } from './supertest-app.js';

/**
 * E2E: розыгрыши — создание с разными параметрами, запуск.
 * Требуется тестовая БД и Redis.
 */
describe('Giveaways (e2e)', () => {
  let app: INestApplication;
  let accessToken: string;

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
    const prisma = moduleFixture.get<PrismaService>(PrismaService);
    let streamer = await streamersService.findByTwitchChannelId('e2e-giveaway-channel');
    if (!streamer) {
      streamer = await streamersService.create({
        twitchChannelId: 'e2e-giveaway-channel',
        twitchChannelName: 'E2E Giveaway',
        twitchUsername: 'e2egiveaway',
        accessToken: 'fake',
        refreshToken: 'fake',
        tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
      });
    }
    await prisma.giveaway.updateMany({
      where: { streamerId: streamer.id, status: 'ACTIVE' },
      data: { status: 'CANCELLED', endedAt: new Date() },
    });
    const loginResult = await authService.login(streamer);
    accessToken = loginResult.access_token;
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

  describe('POST /giveaways — различные и множественные параметры', () => {
    it('создаёт розыгрыш с минимальными параметрами', () => {
      return auth()
        .post('/giveaways')
        .send({
          title: 'Minimal Giveaway',
          type: GiveawayType.CHAT,
        })
        .expect(201)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('id');
          expect(body.title).toBe('Minimal Giveaway');
          expect(body.type).toBe(GiveawayType.CHAT);
          expect(body.status).toBe('PENDING');
        });
    });

    it('создаёт розыгрыш с полными параметрами', () => {
      return auth()
        .post('/giveaways')
        .send({
          title: 'Full Params Giveaway',
          description: 'Description',
          type: GiveawayType.SUB,
          duration: 15,
          settings: { entryMode: 'any_message', keyword: '' },
          rules: {
            subOnly: true,
            excludeVip: true,
            excludeMod: false,
            accountAgeDaysMin: 7,
            messagesMin: 5,
          },
        })
        .expect(201)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('id');
          expect(body.title).toBe('Full Params Giveaway');
          expect(body.duration).toBe(15);
          expect(body).toHaveProperty('rules');
        });
    });

    it('создаёт розыгрыш с типом FM (First Message)', () => {
      return auth()
        .post('/giveaways')
        .send({
          title: 'FM Giveaway',
          type: GiveawayType.FM,
          duration: 10,
        })
        .expect(201)
        .expect((res: Response) => {
          expect(jsonBody(res).type).toBe(GiveawayType.FM);
        });
    });

    it('отклоняет лишние поля (forbidNonWhitelisted)', () => {
      return auth()
        .post('/giveaways')
        .send({
          title: 'Bad',
          type: GiveawayType.CHAT,
          unknownField: 'forbidden',
        })
        .expect(400);
    });
  });

  describe('GET /giveaways и start', () => {
    let giveawayId: string;

    it('GET /giveaways возвращает список', () => {
      return auth()
        .get('/giveaways')
        .expect(200)
        .expect((res: Response) => {
          const list = res.body as unknown[];
          expect(Array.isArray(list)).toBe(true);
          if (list.length > 0) {
            giveawayId = (list[0] as Record<string, unknown>).id as string;
          }
        });
    });

    it('POST /giveaways/:id/start запускает розыгрыш', async () => {
      const create = await auth()
        .post('/giveaways')
        .send({ title: 'To Start', type: GiveawayType.CHAT, duration: 5 });
      if (create.status !== 201) return;
      const id = jsonBody(create).id as string;

      return auth()
        .post(`/giveaways/${id}/start`)
        .expect(201)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body.status).toBe('ACTIVE');
          expect(body).toHaveProperty('startedAt');
        });
    });
  });
});
