import { HttpException, HttpStatus, Injectable, BadRequestException } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { PUBG_KEYS, PUBG_MAX_ACTIVE_PER_CHANNEL } from './public-giveaway.constants.js';

const CREATE_MAX_PER_MIN = 4;
const CREATE_MAX_PER_HOUR = 20;
const CREATE_MINUTE_WINDOW_SEC = 60;
const CREATE_HOUR_WINDOW_SEC = 3600;

@Injectable()
export class PublicGiveawayAntiSpamService {
  constructor(private readonly redis: RedisService) {}

  assertNotBot(honeypot?: string): void {
    if (honeypot?.trim()) {
      throw new BadRequestException('Invalid request');
    }
  }

  assertChannelLoginFormat(channel: string): void {
    const login = channel.replace(/^@/, '').trim();
    if (login.length < 4 || login.length > 25 || !/^[a-zA-Z0-9_]+$/.test(login)) {
      throw new BadRequestException('Некорректный ник канала Twitch');
    }
  }

  async assertCanCreate(clientIp: string, channelLogin: string): Promise<void> {
    const login = channelLogin.replace(/^@/, '').trim().toLowerCase();
    const minuteKey = `pubg:rl:create:min:${clientIp}`;
    const hourKey = `pubg:rl:create:hour:${clientIp}`;

    const client = this.redis.getClient();
    if (client && typeof client.multi === 'function') {
      const res = await client
        .multi()
        .scard(PUBG_KEYS.login(login))
        .incr(minuteKey)
        .incr(hourKey)
        .exec();

      const activeOnChannel = Number(res?.[0]?.[1] ?? 0);
      const minuteCount = Number(res?.[1]?.[1] ?? 1);
      const hourCount = Number(res?.[2]?.[1] ?? 1);

      if (minuteCount === 1 || hourCount === 1) {
        const expMulti = client.multi();
        if (minuteCount === 1) expMulti.expire(minuteKey, CREATE_MINUTE_WINDOW_SEC);
        if (hourCount === 1) expMulti.expire(hourKey, CREATE_HOUR_WINDOW_SEC);
        void expMulti.exec().catch(() => {});
      }

      if (activeOnChannel >= PUBG_MAX_ACTIVE_PER_CHANNEL) {
        throw new BadRequestException('На этом канале уже идёт отбор. Подождите завершения.');
      }
      if (minuteCount > CREATE_MAX_PER_MIN) {
        throw new HttpException(
          'Слишком много попыток. Подождите минуту и попробуйте снова.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (hourCount > CREATE_MAX_PER_HOUR) {
        throw new HttpException(
          'Превышен лимит запусков с вашего IP. Попробуйте позже.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return;
    }

    const activeOnChannel = await this.redis.scard(PUBG_KEYS.login(login));
    if (activeOnChannel >= PUBG_MAX_ACTIVE_PER_CHANNEL) {
      throw new BadRequestException('На этом канале уже идёт отбор. Подождите завершения.');
    }

    const minuteCount = await this.redis.incr(minuteKey);
    if (minuteCount === 1) {
      await this.redis.expire(minuteKey, CREATE_MINUTE_WINDOW_SEC);
    }
    if (minuteCount > CREATE_MAX_PER_MIN) {
      throw new HttpException(
        'Слишком много попыток. Подождите минуту и попробуйте снова.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const hourCount = await this.redis.incr(hourKey);
    if (hourCount === 1) {
      await this.redis.expire(hourKey, CREATE_HOUR_WINDOW_SEC);
    }
    if (hourCount > CREATE_MAX_PER_HOUR) {
      throw new HttpException(
        'Превышен лимит запусков с вашего IP. Попробуйте позже.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
