/// <reference types="jest" />
/**
 * E2E: полный пайплайн IRC → Bull → TwitchChatService → addParticipant → Redis → WebSocket.
 * Симулируем сообщение чата через добавление джобы в очередь (без реального IRC).
 */
import { type Response } from 'supertest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bull';
import { Queue } from 'bull';
import { io as ioClient, type Socket } from 'socket.io-client';
import { AppModule } from '../../src/app.module.js';
import { AuthService } from '../../src/auth/auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { GiveawaysService } from '../../src/giveaways/giveaways.service.js';
import { ParticipantsService } from '../../src/participants/participants.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { CHAT_MESSAGES_QUEUE } from '../../src/twitch-chat/constants.js';
import { GiveawayType } from '@prisma/client';
import { supertestApp } from './supertest-app.js';

describe('Pipeline (e2e): Bull → handleChatMessage → addParticipant → Redis → WebSocket', () => {
  let app: INestApplication;
  let streamerId: string;
  let giveawayId: string;
  let channelId: string;
  let accessToken: string;
  let chatQueue: Queue;
  let participantsService: ParticipantsService;
  let prisma: PrismaService;
  /** Порт для WebSocket-клиента (сервер слушает только если есть тесты с WS). */
  let serverPort: number;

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

    await app.listen(0);
    const addr = app.getHttpServer().address();
    serverPort = addr && typeof addr === 'object' && 'port' in addr ? addr.port : 3000;

    const authService = moduleFixture.get<AuthService>(AuthService);
    const streamersService = moduleFixture.get<StreamersService>(StreamersService);
    const giveawaysService = moduleFixture.get<GiveawaysService>(GiveawaysService);
    participantsService = moduleFixture.get<ParticipantsService>(ParticipantsService);
    prisma = moduleFixture.get<PrismaService>(PrismaService);
    chatQueue = moduleFixture.get<Queue>(getQueueToken(CHAT_MESSAGES_QUEUE));

    channelId = 'pipeline-test-channel';
    let streamer = await streamersService.findByTwitchChannelId(channelId);
    if (!streamer) {
      streamer = await streamersService.create({
        twitchChannelId: channelId,
        twitchChannelName: 'Pipeline Test',
        twitchUsername: 'pipelinetest',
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
      title: 'Pipeline E2E Giveaway',
      type: GiveawayType.CHAT,
      duration: 10,
    });
    giveawayId = giveaway.id;
    await giveawaysService.start(giveawayId, streamerId);

    await new Promise((r) => setTimeout(r, 300));
  }, 15000);

  afterAll(async () => {
    await app?.close();
  });

  function addChatJob(twitchUserId: string, username: string, message: string) {
    return chatQueue.add({
      userId: twitchUserId,
      username,
      message,
      channelId,
      timestamp: new Date(),
    });
  }

  async function waitForParticipantCount(minCount: number, timeoutMs = 8000) {
    const step = 150;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const count = await participantsService.getParticipantCount(giveawayId);
      if (count >= minCount) return count;
      await new Promise((r) => setTimeout(r, step));
    }
    return await participantsService.getParticipantCount(giveawayId);
  }

  it('одно сообщение в очередь → участник в БД', async () => {
    await addChatJob('pipeline-tw-1', 'pipelineuser1', 'привет');

    const count = await waitForParticipantCount(1);
    expect(count).toBeGreaterThanOrEqual(1);

    const participants = await participantsService.getParticipants(giveawayId);
    const added = participants.find((p) => p.twitchUserId === 'pipeline-tw-1');
    expect(added).toBeDefined();
    expect(added?.twitchUsername).toBe('pipelineuser1');
    expect(added?.isEligible).toBe(true);
  });

  it('несколько сообщений через очередь → несколько участников', async () => {
    await Promise.all([
      addChatJob('pipeline-tw-2', 'user2', 'msg2'),
      addChatJob('pipeline-tw-3', 'user3', 'msg3'),
    ]);

    const count = await waitForParticipantCount(3);
    expect(count).toBeGreaterThanOrEqual(3);

    const participants = await participantsService.getParticipants(giveawayId);
    expect(participants.some((p) => p.twitchUserId === 'pipeline-tw-2')).toBe(true);
    expect(participants.some((p) => p.twitchUserId === 'pipeline-tw-3')).toBe(true);
  });

  it('GET /participants/giveaway/:id возвращает участников после пайплайна', () => {
    return supertestApp(app)
      .get(`/participants/giveaway/${giveawayId}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200)
      .expect((res: Response) => {
        const list = res.body as unknown[];
        expect(Array.isArray(list)).toBe(true);
        expect(list.length).toBeGreaterThanOrEqual(3);
      });
  });

  it('Bull → addParticipant → Redis → WebSocket: клиент получает participant-joined', async () => {
    const socket: Socket = ioClient(`http://127.0.0.1:${serverPort}/giveaways`, {
      auth: { token: accessToken },
      transports: ['websocket', 'polling'],
    });

    await new Promise<void>((resolve, reject) => {
      socket.on('connect', () => resolve());
      socket.on('connect_error', (err: Error) => reject(err));
      setTimeout(() => reject(new Error('Socket connect timeout')), 5000);
    });

    socket.emit('join-giveaway', { giveawayId });
    await new Promise<void>((resolve, reject) => {
      socket.on('joined', () => resolve());
      socket.on('error', (e: { message?: string }) => reject(new Error(e?.message ?? 'WS error')));
      setTimeout(() => reject(new Error('join-giveaway response timeout')), 5000);
    });

    const wsUserId = 'pipeline-ws-' + Date.now();
    const wsUsername = 'wsuser';
    await addChatJob(wsUserId, wsUsername, 'hello ws');

    const participantJoined = await new Promise<{
      twitchUserId: string;
      twitchUsername: string;
    }>((resolve, reject) => {
      socket.on('participant-joined', (payload: unknown) =>
        resolve(payload as { twitchUserId: string; twitchUsername: string }),
      );
      setTimeout(() => reject(new Error('participant-joined timeout')), 10000);
    });

    socket.disconnect();

    expect(participantJoined).toBeDefined();
    expect(participantJoined.twitchUserId).toBe(wsUserId);
    expect(participantJoined.twitchUsername).toBe(wsUsername);
  });
});
