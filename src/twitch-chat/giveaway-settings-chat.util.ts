import { normalizeEntryMode } from '../channel-points/channel-points.types.js';

/** Нормализованный JSON settings розыгрыша для ветвлений в чате. */
export function readGiveawaySettingsRecord(settings: unknown): Record<string, unknown> {
  return settings && typeof settings === 'object' ? (settings as Record<string, unknown>) : {};
}

export function getChatEntryModeNormalized(settings: unknown): string {
  return normalizeEntryMode(readGiveawaySettingsRecord(settings).entryMode);
}

export function isChannelPointsChatEntry(settings: unknown): boolean {
  return getChatEntryModeNormalized(settings) === 'channel_points';
}

export function getChatKeywordTrimmed(settings: unknown): string {
  const s = readGiveawaySettingsRecord(settings);
  const keyword = s.keyword;
  return typeof keyword === 'string' ? keyword.trim() : '';
}

/** Режим «любое сообщение»: явный any_message / пустой keyword. */
export function isAnyMessageChatEntry(
  entryModeNormalized: string,
  keywordTrimmed: string,
): boolean {
  return (
    entryModeNormalized === 'any_message' ||
    entryModeNormalized === 'anymessage' ||
    keywordTrimmed === ''
  );
}
