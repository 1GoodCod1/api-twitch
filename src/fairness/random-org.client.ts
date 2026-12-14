/**
 * Разбор старых подписей RANDOM.ORG (Signed API v4) только для отображения и проверки
 * исторических розыгрышей V1. Новые запросы в RANDOM.ORG удалены.
 */

export interface RandomOrgProof {
  serialNumber: number;
  signature: string;
  random: Record<string, unknown>;
}

export function signedTicketOf(random: Record<string, unknown> | null | undefined): number | null {
  if (!random) return null;
  const data = random.data;
  const raw = Array.isArray(data) ? data[0] : undefined;
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw)
        ? Number(raw)
        : NaN;
  return Number.isInteger(n) ? n : null;
}

export function parseRandomOrgProof(raw: string | null | undefined): RandomOrgProof | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      serialNumber?: unknown;
      signature?: unknown;
      random?: unknown;
    };
    if (
      typeof parsed.serialNumber !== 'number' ||
      typeof parsed.signature !== 'string' ||
      !parsed.random ||
      typeof parsed.random !== 'object'
    ) {
      return null;
    }
    return {
      serialNumber: parsed.serialNumber,
      signature: parsed.signature,
      random: parsed.random as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}
