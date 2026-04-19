/// <reference types="jest" />
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { type Response } from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { AuthService } from '../../src/auth/auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { SessionService } from '../../src/auth/services/session.service.js';
import { JwtService } from '@nestjs/jwt';
import { Streamer } from '@prisma/client';
import { STREAMER_SESSION_COOKIE } from '../../src/auth/constants.js';
import { supertestApp, jsonBody } from './supertest-app.js';

/**
 * E2E: авторизация и сессии.
 * Требуется тестовая БД и Redis (например .env.test с DATABASE_URL и REDIS_*).
 */
describe('Auth (e2e)', () => {
  let app: INestApplication;
  let authService: AuthService;
  let streamersService: StreamersService;
  let sessionService: SessionService;
  let jwtService: JwtService;
  let accessToken: string;
  let testStreamer: Streamer;
  const e2eSessionId = 'e2e-session-1';
  const e2eIp = '127.0.0.1';
  const e2eUserAgent = 'supertest-e2e';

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

    authService = moduleFixture.get<AuthService>(AuthService);
    streamersService = moduleFixture.get<StreamersService>(StreamersService);
    sessionService = moduleFixture.get<SessionService>(SessionService);
    jwtService = moduleFixture.get<JwtService>(JwtService);
  });

  afterAll(async () => {
    await app?.close();
  });

  const cookieHeader = () => `${STREAMER_SESSION_COOKIE}=${accessToken}`;

  describe('сессия по JWT', () => {
    beforeAll(async () => {
      let streamer = await streamersService.findByTwitchChannelId('e2e-test-channel');
      if (!streamer) {
        streamer = await streamersService.create({
          twitchChannelId: 'e2e-test-channel',
          twitchChannelName: 'E2E Test',
          twitchUsername: 'e2etest',
          accessToken: 'fake',
          refreshToken: 'fake',
          tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
        });
      }
      testStreamer = streamer;
      const loginResult = await authService.login(streamer, e2eSessionId);
      accessToken = loginResult.access_token;
      await sessionService.createSession(e2eSessionId, streamer.id, e2eIp, e2eUserAgent);
    });

    it('GET /auth/me возвращает профиль при валидном JWT', () => {
      return supertestApp(app)
        .get('/auth/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('id', testStreamer.id);
          expect(body).toHaveProperty('twitchChannelId', testStreamer.twitchChannelId);
          expect(body).toHaveProperty('twitchUsername');
        });
    });

    it('GET /auth/me возвращает 401 без токена', () => {
      return supertestApp(app).get('/auth/me').expect(401);
    });

    it('GET /auth/me возвращает 401 при невалидном токене', () => {
      return supertestApp(app)
        .get('/auth/me')
        .set('Authorization', 'Bearer invalid-token')
        .expect(401);
    });

    it('GET /auth/refresh возвращает streamer при валидной cookie-сессии', () => {
      return supertestApp(app)
        .get('/auth/refresh')
        .set('Cookie', cookieHeader())
        .set('User-Agent', e2eUserAgent)
        .set('X-Forwarded-For', e2eIp)
        .expect(200)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('streamer');
          expect(body.streamer as Record<string, unknown>).toHaveProperty('id', testStreamer.id);
        });
    });

    it('GET /auth/refresh возвращает 401 без cookie', () => {
      return supertestApp(app).get('/auth/refresh').expect(401);
    });
  });

  describe('управление сессиями', () => {
    beforeAll(async () => {
      let streamer = await streamersService.findByTwitchChannelId('e2e-test-channel');
      if (!streamer) {
        streamer = await streamersService.create({
          twitchChannelId: 'e2e-test-channel',
          twitchChannelName: 'E2E Test',
          twitchUsername: 'e2etest',
          accessToken: 'fake',
          refreshToken: 'fake',
          tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
        });
      }
      testStreamer = streamer;
      const loginResult = await authService.login(streamer, e2eSessionId);
      accessToken = loginResult.access_token;
      await sessionService.createSession(e2eSessionId, streamer.id, e2eIp, e2eUserAgent);
    });

    it('GET /auth/sessions возвращает список активных сессий', () => {
      return supertestApp(app)
        .get('/auth/sessions')
        .set('Cookie', cookieHeader())
        .set('User-Agent', e2eUserAgent)
        .set('X-Forwarded-For', e2eIp)
        .expect(200)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('sessions');
          expect(Array.isArray(body.sessions)).toBe(true);
        });
    });

    it('DELETE /auth/sessions/all возвращает success и terminatedCount', () => {
      return supertestApp(app)
        .delete('/auth/sessions/all')
        .set('Cookie', cookieHeader())
        .set('User-Agent', e2eUserAgent)
        .set('X-Forwarded-For', e2eIp)
        .send({ exceptCurrent: true })
        .expect(200)
        .expect((res: Response) => {
          const body = jsonBody(res);
          expect(body).toHaveProperty('success', true);
          expect(body).toHaveProperty('terminatedCount');
        });
    });
  });
});
