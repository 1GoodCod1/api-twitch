import { webcrypto } from 'crypto';
import {
  buildCanonicalPoolTickets,
  computeProvablyFairRoll,
  findTicketOwner,
  generateServerSeedPair,
  hmacSha256Hex,
  sha256Hex,
} from '../../src/fairness/fairness-crypto.util.js';

describe('fairness-crypto.util (Provably Fair HMAC-SHA256-52BIT-V1)', () => {
  it('generates 64-char serverSeed and matching SHA-256 serverSeedHash', () => {
    const { serverSeed, serverSeedHash } = generateServerSeedPair();
    expect(serverSeed).toMatch(/^[0-9a-f]{64}$/);
    expect(serverSeedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(serverSeed)).toBe(serverSeedHash);
  });

  it('builds canonical pool tickets sorted by (entryTimestamp ASC, twitchUserId ASC) with weights', () => {
    const t1 = new Date('2026-11-01T12:00:01.000Z');
    const t2 = new Date('2026-11-01T12:00:02.000Z');

    const snapshot = buildCanonicalPoolTickets([
      { twitchUserId: '200', twitchUsername: 'bob', entryTimestamp: t2, entryWeight: 3 },
      { twitchUserId: '300', twitchUsername: 'charlie', entryTimestamp: t1, entryWeight: 2 },
      { twitchUserId: '100', twitchUsername: 'alice', entryTimestamp: t1, entryWeight: 1 },
    ]);

    expect(snapshot.totalParticipants).toBe(3);
    expect(snapshot.totalTickets).toBe(6);
    expect(snapshot.entries.map((e) => e.twitchUserId)).toEqual(['100', '300', '200']);
    expect(snapshot.entries[0]).toMatchObject({ ticketFrom: 1, ticketTo: 1, entryWeight: 1 });
    expect(snapshot.entries[1]).toMatchObject({ ticketFrom: 2, ticketTo: 3, entryWeight: 2 });
    expect(snapshot.entries[2]).toMatchObject({ ticketFrom: 4, ticketTo: 6, entryWeight: 3 });

    const expectedCanonical = '100:1|300:2|200:3';
    expect(snapshot.participantsHash).toBe(sha256Hex(expectedCanonical));
  });

  it('computes deterministic HMAC-SHA256 52-bit Provably Fair roll and finds exact ticket owner', () => {
    const serverSeed = 'a'.repeat(64);
    const giveawayId = 'giveaway-test-42';
    const snapshot = buildCanonicalPoolTickets([
      {
        twitchUserId: 'u1',
        twitchUsername: 'alpha',
        entryTimestamp: new Date(1000),
        entryWeight: 1,
      },
      {
        twitchUserId: 'u2',
        twitchUsername: 'bravo',
        entryTimestamp: new Date(2000),
        entryWeight: 4,
      },
      {
        twitchUserId: 'u3',
        twitchUsername: 'charlie',
        entryTimestamp: new Date(3000),
        entryWeight: 2,
      },
    ]);

    const r1 = computeProvablyFairRoll(
      serverSeed,
      giveawayId,
      snapshot.participantsHash,
      1,
      snapshot.totalTickets,
    );
    const r1Repeat = computeProvablyFairRoll(
      serverSeed,
      giveawayId,
      snapshot.participantsHash,
      1,
      snapshot.totalTickets,
    );

    expect(r1).toEqual(r1Repeat);
    expect(r1.payload).toBe(`${giveawayId}:${snapshot.participantsHash}:1`);
    expect(r1.hmacHex).toBe(hmacSha256Hex(serverSeed, r1.payload));
    expect(r1.sliceHex).toBe(r1.hmacHex.slice(0, 13));

    const expectedDecimal = Number.parseInt(r1.sliceHex, 16);
    expect(r1.rollDecimal).toBe(expectedDecimal.toString(10));
    expect(r1.winningTicket).toBe((expectedDecimal % snapshot.totalTickets) + 1);
    expect(r1.winningTicket).toBeGreaterThanOrEqual(1);
    expect(r1.winningTicket).toBeLessThanOrEqual(snapshot.totalTickets);

    const owner = findTicketOwner(snapshot.entries, r1.winningTicket);
    expect(owner).not.toBeNull();
    expect(r1.winningTicket).toBeGreaterThanOrEqual(owner!.ticketFrom);
    expect(r1.winningTicket).toBeGreaterThanOrEqual(1);
    expect(r1.winningTicket).toBeLessThanOrEqual(owner!.ticketTo);
  });

  it('matches W3C Web Crypto API (browser verifier parity) bit-for-bit', async () => {
    const { serverSeed, serverSeedHash } = generateServerSeedPair();
    const snapshot = buildCanonicalPoolTickets([
      { twitchUserId: '771', twitchUsername: 'one', entryTimestamp: new Date(10), entryWeight: 1 },
      { twitchUserId: '882', twitchUsername: 'two', entryTimestamp: new Date(20), entryWeight: 3 },
      {
        twitchUserId: '993',
        twitchUsername: 'three',
        entryTimestamp: new Date(30),
        entryWeight: 2,
      },
    ]);
    const backendRoll = computeProvablyFairRoll(
      serverSeed,
      'gw-webcrypto-parity',
      snapshot.participantsHash,
      1,
      snapshot.totalTickets,
    );

    const enc = new TextEncoder();
    const toHex = (buf: ArrayBuffer) =>
      Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

    const browserSeedHash = toHex(await webcrypto.subtle.digest('SHA-256', enc.encode(serverSeed)));
    expect(browserSeedHash).toBe(serverSeedHash);

    const canonicalStr = snapshot.entries
      .map((e) => `${e.twitchUserId}:${e.entryWeight}`)
      .join('|');
    const browserPoolHash = toHex(
      await webcrypto.subtle.digest('SHA-256', enc.encode(canonicalStr)),
    );
    expect(browserPoolHash).toBe(snapshot.participantsHash);

    const hmacKey = await webcrypto.subtle.importKey(
      'raw',
      enc.encode(serverSeed),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const browserHmac = toHex(
      await webcrypto.subtle.sign('HMAC', hmacKey, enc.encode(backendRoll.payload)),
    );
    expect(browserHmac).toBe(backendRoll.hmacHex);

    const browserSlice = browserHmac.slice(0, 13);
    const browserDec = Number.parseInt(browserSlice, 16);
    const browserWinningTicket = (browserDec % snapshot.totalTickets) + 1;

    expect(browserDec.toString(10)).toBe(backendRoll.rollDecimal);
    expect(browserWinningTicket).toBe(backendRoll.winningTicket);
  });
});
