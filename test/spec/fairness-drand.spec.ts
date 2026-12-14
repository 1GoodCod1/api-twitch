import { jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  FAIRNESS_ALGORITHM_V1,
  FAIRNESS_ALGORITHM_V2,
  TWO_POW_52,
  buildCanonicalPoolTickets,
  computeProvablyFairRollV2,
  sha256Hex,
} from '../../src/fairness/fairness-crypto.util.js';
import {
  DRAND_QUICKNET_CHAIN_INFO,
  DrandInvalidSignatureError,
  DrandUnavailableError,
  computeTargetDrandRound,
  drandRoundForStamp,
  fetchAndVerifyQuicknetRound,
  verifyQuicknetBeacon,
} from '../../src/fairness/drand.client.js';
import { FairnessService } from '../../src/fairness/fairness.service.js';

/** Настоящий подписанный раунд #1000 сети drand quicknet для реальной BLS-проверки. */
const REAL_QUICKNET_ROUND_1000 = {
  round: 1000,
  randomness: 'fe290beca10872ef2fb164d2aa4442de4566183ec51c56ff3cd603d930e54fdd',
  signature:
    'b44679b9a59af2ec876b1a6b1ad52ea9b1615fc3982b19576350f93447cb1125e342b73a8dd2bacbe47e4b6b63ed5e39',
};

describe('DRAND-HMAC-SHA256-V2 crypto & rejection sampling', () => {
  it('is deterministic for identical inputs', () => {
    const input = {
      serverSeed: 'a'.repeat(64),
      giveawayId: 'giveaway-123',
      participantsHash: 'b'.repeat(64),
      rollIndex: 1,
      drandRound: 1000,
      drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
      totalTickets: 37,
    };
    const r1 = computeProvablyFairRollV2(input);
    const r2 = computeProvablyFairRollV2(input);
    expect(r1).toEqual(r2);
    expect(r1.winningTicket).toBeGreaterThanOrEqual(1);
    expect(r1.winningTicket).toBeLessThanOrEqual(37);
    expect(r1.payload).toBe(
      `giveaway-123:${'b'.repeat(64)}:1:1000:${REAL_QUICKNET_ROUND_1000.randomness}`,
    );
  });

  it('produces uniform distribution on small totalTickets without modulo bias', () => {
    const totalTickets = 5;
    const buckets = new Array<number>(totalTickets).fill(0);
    const samples = 5000;
    const participantsHash = sha256Hex('u1:1|u2:1|u3:1|u4:1|u5:1');

    for (let i = 0; i < samples; i++) {
      const res = computeProvablyFairRollV2({
        serverSeed: sha256Hex(`seed-${i}`),
        giveawayId: 'uniform-test',
        participantsHash,
        rollIndex: 1,
        drandRound: 1000 + i,
        drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
        totalTickets,
      });
      expect(res.winningTicket).toBeGreaterThanOrEqual(1);
      expect(res.winningTicket).toBeLessThanOrEqual(totalTickets);
      buckets[res.winningTicket - 1] += 1;
    }

    // Ожидаем ~1000 в каждой корзине; 4 sigma ≈ 113, допуск ±150 надёжно исключает перекос
    for (const count of buckets) {
      expect(count).toBeGreaterThan(850);
      expect(count).toBeLessThan(1150);
    }
  });

  it('skips rejected chunks and continues to payload:n when all 4 chunks >= limit', () => {
    // totalTickets = 2^51 + 1 => limit = 2^51 + 1, каждый 52-битный кусок отбрасывается с p ≈ 0.5,
    // все 4 куска n=0 отбрасываются с p ≈ 1/16, поэтому за 200 сидов гарантированно увидим chunkIndex > 0 и continuationIndex >= 1.
    const totalTickets = Math.floor(TWO_POW_52 / 2) + 1;
    const limit = Math.floor(TWO_POW_52 / totalTickets) * totalTickets;
    expect(limit).toBe(totalTickets);

    let sawChunkGt0 = false;
    let sawContinuationGt0 = false;

    for (let i = 0; i < 200; i++) {
      const res = computeProvablyFairRollV2({
        serverSeed: sha256Hex(`rej-seed-${i}`),
        giveawayId: 'rejection-test',
        participantsHash: 'c'.repeat(64),
        rollIndex: 1,
        drandRound: 1000,
        drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
        totalTickets,
      });
      const acceptedVal = Number.parseInt(res.sliceHex, 16);
      expect(acceptedVal).toBeLessThan(limit);
      expect(res.winningTicket).toBe((acceptedVal % totalTickets) + 1);
      if (res.chunkIndex > 0) sawChunkGt0 = true;
      if (res.continuationIndex > 0) sawContinuationGt0 = true;
      if (sawChunkGt0 && sawContinuationGt0) break;
    }

    expect(sawChunkGt0).toBe(true);
    expect(sawContinuationGt0).toBe(true);
  });

  it('matches Web Crypto and deterministic shared test vectors (including continuation)', async () => {
    const hugeTotal = Math.floor(TWO_POW_52 / 2) + 1;
    // Находим сид, который гарантированно требует continuationIndex >= 1
    let continuationSeed = '';
    for (let i = 0; i < 300; i++) {
      const candidate = sha256Hex(`vec-cont-${i}`);
      const r = computeProvablyFairRollV2({
        serverSeed: candidate,
        giveawayId: 'shared-cont',
        participantsHash: 'd'.repeat(64),
        rollIndex: 2,
        drandRound: 1000,
        drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
        totalTickets: hugeTotal,
      });
      if (r.continuationIndex >= 1) {
        continuationSeed = candidate;
        break;
      }
    }
    expect(continuationSeed).not.toBe('');

    const vectors = [
      {
        serverSeed: '0123456789abcdef'.repeat(4),
        giveawayId: 'gw-alpha',
        participantsHash: sha256Hex('101:1|102:2|103:1'),
        rollIndex: 1,
        drandRound: 1000,
        drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
        totalTickets: 4,
      },
      {
        serverSeed: 'fedcba9876543210'.repeat(4),
        giveawayId: 'gw-beta',
        participantsHash: sha256Hex('201:3|202:5|203:7|204:11'),
        rollIndex: 3,
        drandRound: 34654000,
        drandRandomness: 'deadbeef'.repeat(8),
        totalTickets: 26,
      },
      {
        serverSeed: continuationSeed,
        giveawayId: 'shared-cont',
        participantsHash: 'd'.repeat(64),
        rollIndex: 2,
        drandRound: 1000,
        drandRandomness: REAL_QUICKNET_ROUND_1000.randomness,
        totalTickets: hugeTotal,
      },
    ];

    const enc = new TextEncoder();
    const hmacWebCrypto = async (key: string, msg: string) => {
      const k = await globalThis.crypto.subtle.importKey(
        'raw',
        enc.encode(key),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      const sig = await globalThis.crypto.subtle.sign('HMAC', k, enc.encode(msg));
      return Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    };

    for (const vec of vectors) {
      const backend = computeProvablyFairRollV2(vec);
      const payload = `${vec.giveawayId}:${vec.participantsHash}:${vec.rollIndex}:${vec.drandRound}:${vec.drandRandomness}`;
      const limit = Math.floor(TWO_POW_52 / vec.totalTickets) * vec.totalTickets;
      const baseHmac = await hmacWebCrypto(vec.serverSeed, payload);
      let webTicket = 0;
      let webSlice = '';
      for (let n = 0; n < 100 && webTicket === 0; n++) {
        const digest = n === 0 ? baseHmac : await hmacWebCrypto(vec.serverSeed, `${payload}:${n}`);
        for (let c = 0; c < 4; c++) {
          const s = digest.slice(c * 13, c * 13 + 13);
          const x = Number.parseInt(s, 16);
          if (x < limit) {
            webTicket = (x % vec.totalTickets) + 1;
            webSlice = s;
            break;
          }
        }
      }
      expect(baseHmac).toBe(backend.hmacHex);
      expect(webSlice).toBe(backend.sliceHex);
      expect(webTicket).toBe(backend.winningTicket);
    }
  });
});

describe('drand.client (mocked mirrors & real BLS12-381 verification)', () => {
  it('drandRoundForStamp takes the first round released after the stamp surely exists', () => {
    const genesisMs = DRAND_QUICKNET_CHAIN_INFO.genesis_time * 1000;
    // Метка 10 с (реально 10..11 с): раунд 5 выходит в 12 с — первый после 11 с
    expect(drandRoundForStamp(genesisMs + 10_000)).toBe(5);
    // Метка 11 с (реально до 12 с): раунд 5 в 12 с — подходит (выходит не раньше)
    expect(drandRoundForStamp(genesisMs + 11_000)).toBe(5);
    // Метка 12 с: раунд 6 в 15 с
    expect(drandRoundForStamp(genesisMs + 12_000)).toBe(6);
  });

  it('computeTargetDrandRound picks the earliest round at least 2s ahead', () => {
    const genesisMs = DRAND_QUICKNET_CHAIN_INFO.genesis_time * 1000;
    const roundAt = (r: number) => genesisMs + (r - 1) * 3000;
    // genesis + 10.0s: раунд 5 выходит в 12 с — через 2 с, подходит
    expect(computeTargetDrandRound(genesisMs + 10_000)).toBe(5);
    // genesis + 10.6s: раунд 5 через 1,4 с — мало, берём 6
    expect(computeTargetDrandRound(genesisMs + 10_600)).toBe(6);
    // genesis + 10.1s: раунд 5 через 1,9 с — мало, берём 6
    expect(computeTargetDrandRound(genesisMs + 10_100)).toBe(6);
    // genesis + 11.99s: раунд 5 почти вышел — 6
    expect(computeTargetDrandRound(genesisMs + 11_990)).toBe(6);
    // Запас всегда от 2 до 5 с
    for (let t = 0; t < 9000; t += 137) {
      const now = genesisMs + 60_000 + t;
      const lead = roundAt(computeTargetDrandRound(now)) - now;
      expect(lead).toBeGreaterThanOrEqual(2000);
      expect(lead).toBeLessThanOrEqual(5000);
    }
  });

  it('verifies a valid real quicknet BLS signature', async () => {
    const ok = await verifyQuicknetBeacon(REAL_QUICKNET_ROUND_1000, 1000);
    expect(ok).toBe(true);
  });

  it('fetches and verifies beacon from mocked mirror (with failover)', async () => {
    let calls = 0;
    const mockFetch = (async (url: string | URL | Request) => {
      calls += 1;
      const href = String(url);
      if (href.startsWith('https://api.drand.sh/')) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(JSON.stringify(REAL_QUICKNET_ROUND_1000), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const beacon = await fetchAndVerifyQuicknetRound(1000, {
      fetchFn: mockFetch,
      sleepFn: async () => undefined,
      nowFn: () => (DRAND_QUICKNET_CHAIN_INFO.genesis_time + 1000 * 3) * 1000,
      maxWaitMs: 5_000,
    });

    expect(calls).toBe(2);
    expect(beacon.round).toBe(1000);
    expect(beacon.randomness).toBe(REAL_QUICKNET_ROUND_1000.randomness);
    expect(beacon.signature).toBe(REAL_QUICKNET_ROUND_1000.signature);
    expect(beacon.chainHash).toBe(DRAND_QUICKNET_CHAIN_INFO.hash);
  });

  it('throws DrandInvalidSignatureError when signature is tampered', async () => {
    const tampered = {
      ...REAL_QUICKNET_ROUND_1000,
      signature: '00' + REAL_QUICKNET_ROUND_1000.signature.slice(2),
    };
    let now = (DRAND_QUICKNET_CHAIN_INFO.genesis_time + 1000 * 3) * 1000;
    const mockFetch = (async () =>
      new Response(JSON.stringify(tampered), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await expect(
      fetchAndVerifyQuicknetRound(1000, {
        fetchFn: mockFetch,
        sleepFn: async (ms) => {
          now += ms;
        },
        nowFn: () => now,
        maxWaitMs: 1_000,
      }),
    ).rejects.toThrow(DrandInvalidSignatureError);
  });

  it('throws DrandUnavailableError when all mirrors fail after backoff', async () => {
    let now = (DRAND_QUICKNET_CHAIN_INFO.genesis_time + 1000 * 3) * 1000;
    let sleepCalls = 0;
    const mockFetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    await expect(
      fetchAndVerifyQuicknetRound(1000, {
        fetchFn: mockFetch,
        sleepFn: async (ms) => {
          sleepCalls += 1;
          now += Math.max(ms, 500);
        },
        nowFn: () => now,
        maxWaitMs: 2_000,
      }),
    ).rejects.toThrow(DrandUnavailableError);
    expect(sleepCalls).toBeGreaterThanOrEqual(2);
  });
});

describe('FairnessService V2 commit-before-drand and V1 no-substitution', () => {
  it('commits PENDING roll before fetching drand and updates to COMPLETED', async () => {
    const callOrder: string[] = [];
    const createdRows: Array<Record<string, unknown>> = [];
    const updatedRows: Array<Record<string, unknown>> = [];

    const prismaMock = {
      fairnessRoll: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          callOrder.push('db.create.PENDING');
          createdRows.push(data);
          return { id: 'roll-1', ...data };
        }),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          callOrder.push(`db.update.${String(data.status)}`);
          updatedRows.push(data);
          return { id: 'roll-1', ...data };
        }),
      },
      fairnessSession: {
        findUnique: jest.fn(async () => ({ seedRevealedAt: null })),
        update: jest.fn(async () => ({})),
      },
    };
    const redisMock = {};

    class TestFairnessService extends FairnessService {
      protected override async stampCommit(payload: string) {
        callOrder.push(`stamp.${payload.split(':').length}`);
        return { token: 'dG9rZW4=', at: new Date(1_700_000_000_000), tsa: 'TestTSA' };
      }
      protected override async fetchDrandRound(targetRound: number) {
        callOrder.push(`drand.fetch.${targetRound}`);
        return {
          round: targetRound,
          randomness: REAL_QUICKNET_ROUND_1000.randomness,
          signature: REAL_QUICKNET_ROUND_1000.signature,
          chainHash: DRAND_QUICKNET_CHAIN_INFO.hash,
        };
      }
    }

    const svc = new TestFairnessService(prismaMock as never, redisMock as never);
    const pool = [
      {
        twitchUserId: '1',
        twitchUsername: 'alice',
        entryWeight: 1,
        entryTimestamp: new Date(1000),
      },
      { twitchUserId: '2', twitchUsername: 'bob', entryWeight: 2, entryTimestamp: new Date(2000) },
    ];
    const snapshot = buildCanonicalPoolTickets(pool);

    const result = await svc.executeAndRecordRoll({
      giveawayId: 'gw-v2',
      serverSeed: 'f'.repeat(64),
      poolCandidates: pool,
      outcome: 'WON',
      revealSeed: true,
    });

    // Порядок: запись PENDING → метка → раунд по метке → drand → итог
    expect(callOrder[0]).toBe('db.create.PENDING');
    expect(callOrder[1]).toBe('stamp.3');
    const fetchAt = callOrder.findIndex((c) => c.startsWith('drand.fetch.'));
    expect(fetchAt).toBeGreaterThan(1);
    expect(callOrder[callOrder.length - 1]).toBe('db.update.COMPLETED');
    // Фиксация: пул и номер броска; раунд выводится из метки, сервер его не выбирает
    const expectedRound = drandRoundForStamp(1_700_000_000_000);
    expect(callOrder[fetchAt]).toBe(`drand.fetch.${expectedRound}`);
    expect(createdRows[0].commitPayload).toBe(`gw-v2:${snapshot.participantsHash}:1`);
    const roundUpdate = updatedRows.find(
      (r) => r.drandRound !== undefined && r.status === undefined,
    );
    expect(roundUpdate?.drandRound).toBe(expectedRound);
    expect(roundUpdate?.commitStampToken).toBe('dG9rZW4=');
    expect(roundUpdate?.commitStampTsa).toBe('TestTSA');
    expect(result.rollView.commit?.payload).toBe(createdRows[0].commitPayload);
    expect(result.rollView.commit?.stampedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(result.rollView.drand?.round).toBe(expectedRound);
    expect(createdRows[0].status).toBe('PENDING');
    expect(createdRows[0].participantsHash).toBe(snapshot.participantsHash);
    expect(updatedRows[updatedRows.length - 1].status).toBe('COMPLETED');
    expect(result.rollView.algorithm).toBe(FAIRNESS_ALGORITHM_V2);
    expect(result.rollView.drand?.randomness).toBe(REAL_QUICKNET_ROUND_1000.randomness);
  });

  it('marks roll FAILED and throws ServiceUnavailableException when drand fails', async () => {
    const updatedRows: Array<Record<string, unknown>> = [];
    const prismaMock = {
      fairnessRoll: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'roll-fail',
          ...data,
        })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updatedRows.push(data);
          return { id: 'roll-fail', ...data };
        }),
      },
      fairnessSession: {
        findUnique: jest.fn(async () => null),
        update: jest.fn(async () => ({})),
      },
    };

    class FailingFairnessService extends FairnessService {
      protected override async fetchDrandRound(): Promise<never> {
        throw new DrandUnavailableError();
      }
    }

    const svc = new FailingFairnessService(prismaMock as never, {} as never);
    await expect(
      svc.executeAndRecordRoll({
        giveawayId: 'gw-fail',
        serverSeed: 'e'.repeat(64),
        poolCandidates: [{ twitchUserId: '1', twitchUsername: 'alice', entryWeight: 1 }],
        outcome: 'WON',
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    // Сначала запись раунда, потом FAILED
    expect(updatedRows[updatedRows.length - 1].status).toBe('FAILED');
  });

  it('does NOT silently substitute winner or ticket for legacy V1 RANDOM.ORG mismatch', async () => {
    const legacySession = {
      giveawayId: 'legacy-gw',
      source: 'STREAMER',
      channelId: 'ch1',
      channelLogin: 'streamer',
      channelDisplayName: 'Streamer',
      channelAvatar: null,
      title: 'Legacy',
      entryMode: 'keyword',
      keywords: ['+'],
      winnersCount: 1,
      serverSeed: '1'.repeat(64),
      serverSeedHash: sha256Hex('1'.repeat(64)),
      seedRevealed: true,
      seedRevealedAt: new Date(),
      status: 'ENDED',
      startedAt: new Date(),
      endedAt: new Date(),
      totalParticipants: 2,
      totalTickets: 2,
      participantsHash: sha256Hex('1:1|2:1'),
      timestampToken: null,
      timestampedAt: null,
      rolls: [
        {
          rollIndex: 1,
          algorithm: FAIRNESS_ALGORITHM_V1,
          participantsCount: 2,
          totalTickets: 2,
          participantsHash: sha256Hex('1:1|2:1'),
          drandRound: null,
          drandRandomness: null,
          drandSignature: null,
          drandChainHash: null,
          payload: 'legacy-gw:hash:1',
          hmacHex: '0'.repeat(64),
          sliceHex: '0'.repeat(13),
          rollDecimal: '0',
          winningTicket: 1,
          winnerTwitchUserId: '1',
          winnerUsername: 'recorded_alice',
          winnerTicketFrom: 1,
          winnerTicketTo: 1,
          winnerWeight: 1,
          outcome: 'WON',
          rejectionReason: null,
          // RANDOM.ORG вернул билет #2 вместо записанного #1!
          randomOrgProof: JSON.stringify({
            serialNumber: 42,
            signature: 'sig',
            random: { data: [2], min: 1, max: 2 },
          }),
          drawnAt: new Date(),
        },
      ],
    };

    const prismaMock = {
      fairnessSession: { findUnique: jest.fn(async () => legacySession) },
      fairnessEntry: {
        count: jest.fn(async () => 2),
        findMany: jest.fn(async () => [
          {
            twitchUserId: '1',
            twitchUsername: 'recorded_alice',
            entryWeight: 1,
            ticketFrom: 1,
            ticketTo: 1,
            entryTimestamp: new Date(),
            isEligible: true,
            rejectionReason: null,
          },
          {
            twitchUserId: '2',
            twitchUsername: 'other_bob',
            entryWeight: 1,
            ticketFrom: 2,
            ticketTo: 2,
            entryTimestamp: new Date(),
            isEligible: true,
            rejectionReason: null,
          },
        ]),
      },
      chatMessage: { findMany: jest.fn(async () => []) },
      winner: { findMany: jest.fn(async () => []) },
      giveaway: { findUnique: jest.fn(async () => ({ status: 'ENDED' })) },
      fairnessRoll: {
        findMany: jest.fn(async () => [
          {
            rollIndex: 2,
            participantsCount: 2,
            totalTickets: 2,
            participantsHash: 'h'.repeat(64),
            drandRound: 123,
            status: 'FAILED',
            rejectionReason: 'drand недоступен',
            committedAt: new Date(5000),
            commitPayload: 'legacy-gw:hh:2:123',
            commitStampToken: null,
            commitStampedAt: null,
            commitStampTsa: null,
          },
        ]),
      },
    };
    const redisMock = {
      getClient: () => ({ hgetall: async () => ({}) }),
    };

    const svc = new FairnessService(prismaMock as never, redisMock as never);
    const cert = await svc.getPublicCertificate('legacy-gw');

    // Сертификат обязан показать ровно записанного победителя и записанный билет (без подмены на #2 / other_bob!)
    expect(cert.fairness.rolls[0].winningTicket).toBe(1);
    expect(cert.fairness.rolls[0].winnerUsername).toBe('recorded_alice');
    expect(cert.fairness.rolls[0].algorithm).toBe(FAIRNESS_ALGORITHM_V1);
    // Неудачная попытка видна открыто
    expect(cert.fairness.failedAttempts).toHaveLength(1);
    expect(cert.fairness.failedAttempts?.[0]).toMatchObject({
      rollIndex: 2,
      drandRound: 123,
      reason: 'drand недоступен',
    });
    expect(cert.fairness.failedAttempts?.[0].commit?.payload).toBe('legacy-gw:hh:2:123');
  });

  it('takes the next rollIndex when a concurrent roll grabbed the same number', async () => {
    let creates = 0;
    const prismaMock = {
      fairnessRoll: {
        findFirst: jest.fn(async () => (creates === 0 ? null : { rollIndex: 1 })),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          creates += 1;
          if (creates === 1) throw Object.assign(new Error('unique'), { code: 'P2002' });
          return { id: 'roll-2', ...data };
        }),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'roll-2',
          ...data,
        })),
      },
      fairnessSession: { findUnique: jest.fn(async () => null), update: jest.fn(async () => ({})) },
    };
    class RaceService extends FairnessService {
      protected override async fetchDrandRound(targetRound: number) {
        return {
          round: targetRound,
          randomness: REAL_QUICKNET_ROUND_1000.randomness,
          signature: REAL_QUICKNET_ROUND_1000.signature,
          chainHash: DRAND_QUICKNET_CHAIN_INFO.hash,
        };
      }
    }
    const svc = new RaceService(prismaMock as never, {} as never);
    const result = await svc.executeAndRecordRoll({
      giveawayId: 'gw-race',
      serverSeed: 'a'.repeat(64),
      poolCandidates: [{ twitchUserId: '1', twitchUsername: 'alice', entryWeight: 1 }],
      outcome: 'WON',
    });
    expect(creates).toBe(2);
    expect(result.rollIndex).toBe(2);
  });
});
