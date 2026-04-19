import type { INestApplication } from '@nestjs/common';
import type { Server } from 'http';
import request, { type Response } from 'supertest';

/**
 * Обёртка над supertest: `INestApplication.getHttpServer()` имеет широкий тип,
 * а в строгих настройках IDE цепочка `.get()` может выводиться как `unknown`.
 */
export function supertestApp(app: INestApplication) {
  return request(app.getHttpServer() as Server);
}

/** Тело JSON-ответа в типах superagent/supertest часто `unknown`. */
export function jsonBody(res: Response): Record<string, unknown> {
  return res.body as Record<string, unknown>;
}
