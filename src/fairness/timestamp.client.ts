import { createHash } from 'crypto';

const SHA256_ALG = Buffer.from('300d06096086480165030402010500', 'hex');

/** Публичные бесплатные службы меток времени RFC 3161, по порядку. */
export const TIMESTAMP_AUTHORITIES: readonly { name: string; url: string }[] = [
  { name: 'DigiCert', url: 'http://timestamp.digicert.com' },
  { name: 'Sectigo', url: 'http://timestamp.sectigo.com' },
  { name: 'FreeTSA', url: 'https://freetsa.org/tsr' },
];

export interface TimestampProof {
  /** Ответ TSA (TimeStampResp, DER) в base64 */
  token: string;
  /** genTime из ответа (точность — секунда, время округлено вниз) */
  at: Date;
  /** Какая служба поставила метку */
  tsa: string;
}

/** Запрос метки времени RFC 3161 на SHA-256 (certReq = true, чтобы ответ проверялся без доп. файлов). */
function timestampQuery(hash: Buffer): Buffer {
  const imprint = Buffer.concat([
    Buffer.from([0x30, 0x31]),
    SHA256_ALG,
    Buffer.from([0x04, 0x20]),
    hash,
  ]);
  const body = Buffer.concat([
    Buffer.from([0x02, 0x01, 0x01]),
    imprint,
    Buffer.from([0x01, 0x01, 0xff]),
  ]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** genTime — первое GeneralizedTime в ответе (у сертификатов до 2050 года UTCTime, его шаблон не ловит). */
function readGenTime(buf: Buffer): Date | null {
  const text = buf.toString('latin1');
  const match = text.match(/(20\d{12})(?:\.\d+)?Z/);
  if (!match) return null;
  const raw = match[1];
  const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function askAuthority(
  url: string,
  hash: Buffer,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<{ token: string; at: Date } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/timestamp-query' },
      body: new Uint8Array(timestampQuery(hash)),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    // В ответе обязан быть отпечаток запроса — иначе это не наша метка
    if (!buf.includes(hash)) return null;
    const at = readGenTime(buf);
    if (!at) return null;
    return { token: buf.toString('base64'), at };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Метка времени на SHA-256(payload): доказывает, что строка существовала не позже `at`.
 * Спрашивает все службы сразу и берёт первый годный ответ — чем раньше метка, тем лучше.
 */
export async function requestTimestamp(
  payload: string,
  opts: { perAuthorityMs?: number; fetchFn?: typeof fetch } = {},
): Promise<TimestampProof | null> {
  const hash = createHash('sha256').update(payload, 'utf8').digest();
  const perAuthorityMs = opts.perAuthorityMs ?? 4000;
  const fetchFn = opts.fetchFn ?? fetch;
  const attempts = TIMESTAMP_AUTHORITIES.map(async (authority) => {
    const got = await askAuthority(authority.url, hash, perAuthorityMs, fetchFn);
    if (!got) throw new Error(`${authority.name}: нет метки`);
    return { ...got, tsa: authority.name } satisfies TimestampProof;
  });
  try {
    return await Promise.any(attempts);
  } catch {
    return null;
  }
}

/** Совместимость: метка сессии (после броска). */
export async function requestFreeTimestamp(
  payload: string,
): Promise<{ token: string; at: Date } | null> {
  const stamped = await requestTimestamp(payload, { perAuthorityMs: 8000 });
  return stamped ? { token: stamped.token, at: stamped.at } : null;
}
