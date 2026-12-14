import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { jest } from '@jest/globals';
import { AdminCrudService } from '../../src/admin/admin-crud.service.js';
import { AdminPanelService } from '../../src/admin/admin-panel.service.js';
import type { AdminActor } from '../../src/admin/admin-audit.service.js';

type Args = Record<string, unknown>;

function crudWithPrisma() {
  const calls: { model: string; method: string; args: Args }[] = [];
  const delegate = (model: string) => ({
    findMany: jest.fn(async (args: Args) => {
      calls.push({ model, method: 'findMany', args });
      return [];
    }),
    findUnique: jest.fn(async (args: Args) => {
      calls.push({ model, method: 'findUnique', args });
      return { id: 'x' };
    }),
    create: jest.fn(async (args: Args) => ({ id: 'x', ...args })),
    update: jest.fn(async (args: Args) => {
      calls.push({ model, method: 'update', args });
      return { id: 'x', ...(args.data as Args) };
    }),
    delete: jest.fn(async (args: Args) => {
      calls.push({ model, method: 'delete', args });
      return { id: 'x' };
    }),
    count: jest.fn(async () => 0),
  });
  const prisma = {
    streamer: delegate('streamer'),
    user: delegate('user'),
    winner: delegate('winner'),
    giveaway: delegate('giveaway'),
    streamerNote: delegate('streamerNote'),
    participant: delegate('participant'),
  };
  return { crud: new AdminCrudService(prisma as never), calls };
}

describe('Admin CRUD security', () => {
  it('never returns Twitch tokens of streamers and users, nor Steam trade links', async () => {
    const { crud, calls } = crudWithPrisma();
    await crud.getList('streamers', {}, {});
    await crud.getOne('streamers', 'x');
    await crud.getMany('users', ['x']);
    await crud.getManyReference('users', 'id', 'x', {}, {});
    for (const c of calls) {
      expect(c.args.omit).toMatchObject({ accessToken: true, refreshToken: true });
    }
    // Трейд-ссылка с токеном не попадает даже в админку: экран могут видеть на стриме
    expect(
      calls
        .filter((c) => c.model === 'user')
        .every((c) => (c.args.omit as Record<string, boolean>).steamTradeUrl),
    ).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it('keeps read-only resources read-only', async () => {
    const { crud } = crudWithPrisma();
    await expect(crud.update('winners', 'x', { status: 'WON' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(crud.update('participants', 'x', { isEligible: false })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('writes only whitelisted fields with valid types', async () => {
    const { crud, calls } = crudWithPrisma();
    await crud.update('streamers', 'x', {
      botEnabled: true,
      email: 'A@B.RU',
      role: 'ADMIN',
      accessToken: 'stolen',
      isActive: false,
    });
    const upd = calls.find((c) => c.method === 'update');
    expect(upd?.args.data).toEqual({ botEnabled: true, email: 'a@b.ru' });
    expect(upd?.args.omit).toEqual({ accessToken: true, refreshToken: true });

    await expect(crud.update('streamers', 'x', { botEnabled: 'yes' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(crud.update('streamers', 'x', { email: 'not-an-email' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(crud.update('streamers', 'x', { role: 'ADMIN' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(crud.update('users', 'x', { accessToken: 'x' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('blocks generic create and dangerous deletes', async () => {
    const { crud, calls } = crudWithPrisma();
    await expect(crud.create('streamers', { twitchUsername: 'x' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(crud.removeResource('streamers', 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(crud.removeResource('giveaways', 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(crud.removeResource('streamerNotes', 'x')).resolves.toEqual({ id: 'x' });
    expect(calls.filter((c) => c.method === 'delete').map((c) => c.model)).toEqual([
      'streamerNote',
    ]);
  });
});

describe('Admin panel actions', () => {
  const actor: AdminActor = {
    id: 'admin-1',
    twitchId: '1',
    name: 'boss',
    ip: null,
    userAgent: null,
  };

  function panel(target: {
    id: string;
    twitchUsername: string;
    role: string;
    isActive: boolean;
    twitchChannelId: string;
  }) {
    const audits: unknown[] = [];
    const terminated: string[] = [];
    const prisma = {
      streamer: {
        findUnique: jest.fn(async () => ({ ...target })),
        update: jest.fn(async ({ data }: { data: Args }) => ({ ...target, ...data })),
      },
      streamerAssistant: { findUnique: jest.fn(async () => ({ twitchUserId: '77' })) },
    };
    const sessions = {
      terminateAllUserSessions: jest.fn(async (key: string) => {
        terminated.push(key);
        return 2;
      }),
    };
    const assistants = {
      assistantSessionOwnerKey: (s: string, t: string) => `${s}:assistant:${t}`,
    };
    const config = { get: () => '' };
    const audit = {
      log: jest.fn(async (_a: unknown, e: unknown) => audits.push(e)),
      list: jest.fn(),
    };
    const svc = new AdminPanelService(
      prisma as never,
      {} as never,
      sessions as never,
      assistants as never,
      {} as never,
      config as never,
      audit as never,
    );
    return { svc, audits, terminated, prisma };
  }

  it('requires the nickname to confirm a role change and forbids changing yourself', async () => {
    const { svc } = panel({
      id: 's-2',
      twitchUsername: 'Victim',
      role: 'STREAMER',
      isActive: true,
      twitchChannelId: '2',
    });
    await expect(svc.setStreamerRole(actor, 's-2', 'ADMIN', 'wrong')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(svc.setStreamerRole(actor, 's-2', 'ROOT', 'victim')).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const self = panel({
      id: 'admin-1',
      twitchUsername: 'boss',
      role: 'ADMIN',
      isActive: true,
      twitchChannelId: '1',
    });
    await expect(
      self.svc.setStreamerRole(actor, 'admin-1', 'STREAMER', 'boss'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      self.svc.setStreamerActive(actor, 'admin-1', false, 'boss'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('role change kills old sessions and is written to the audit log', async () => {
    const { svc, audits, terminated } = panel({
      id: 's-2',
      twitchUsername: 'Victim',
      role: 'STREAMER',
      isActive: true,
      twitchChannelId: '2',
    });
    const res = await svc.setStreamerRole(actor, 's-2', 'ADMIN', 'victim');
    expect(res.changed).toBe(true);
    expect(terminated).toEqual(['s-2', 's-2:assistant:77']);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'grant_admin',
      resource: 'streamers',
      resourceId: 's-2',
    });
  });

  it('disabling a streamer ends their sessions and the assistant sessions', async () => {
    const { svc, audits, terminated } = panel({
      id: 's-3',
      twitchUsername: 'Someone',
      role: 'STREAMER',
      isActive: true,
      twitchChannelId: '3',
    });
    const res = await svc.setStreamerActive(actor, 's-3', false, 'someone');
    expect(res.terminated).toBe(4);
    expect(terminated).toEqual(['s-3', 's-3:assistant:77']);
    expect(audits[0]).toMatchObject({ action: 'disable_streamer' });
  });
});
