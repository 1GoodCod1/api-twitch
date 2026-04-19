/**
 * Утилиты для работы с Redis Bitmap
 * Используется для эффективной дедупликации участников розыгрышей
 */

import * as crypto from 'crypto';

/**
 * Размер bitmap (32 миллиона бит = 4 MB)
 * Поддерживает до 32M уникальных позиций с низкой вероятностью коллизий
 */
export const BITMAP_SIZE = 32 * 1024 * 1024; // 32M bits = 4 MB

/**
 * TTL для bitmap и связанных ключей (24 часа)
 */
export const BITMAP_TTL_SECONDS = 24 * 60 * 60;

/**
 * Вычисляет позицию в bitmap для Twitch User ID
 * Использует xxHash для быстрого хеширования
 * 
 * @param twitchUserId - Twitch User ID (строка)
 * @returns Позиция в bitmap (0 до BITMAP_SIZE-1)
 */
export function getBitmapOffset(twitchUserId: string): number {
  // Используем MD5 для совместимости (можно заменить на xxHash для еще большей скорости)
  const hash = crypto.createHash('md5').update(twitchUserId).digest();
  
  // Берем первые 4 байта и преобразуем в число
  const num = hash.readUInt32BE(0);
  
  // Возвращаем позицию в диапазоне [0, BITMAP_SIZE)
  return num % BITMAP_SIZE;
}

/**
 * Генерирует ключ для bitmap розыгрыша
 */
export function getBitmapKey(giveawayId: string): string {
  return `giveaway:bitmap:${giveawayId}`;
}

/**
 * Генерирует ключ для SET участников
 */
export function getParticipantsSetKey(giveawayId: string): string {
  return `giveaway:participants:${giveawayId}`;
}

/**
 * Генерирует ключ для счетчика eligible участников
 */
export function getEligibleCountKey(giveawayId: string): string {
  return `giveaway:count:eligible:${giveawayId}`;
}

/**
 * Вычисляет приблизительную вероятность коллизии в bitmap
 * 
 * @param participants - Количество участников
 * @param bitmapSize - Размер bitmap (по умолчанию BITMAP_SIZE)
 * @returns Вероятность коллизии (0-1)
 */
export function calculateCollisionProbability(
  participants: number,
  bitmapSize: number = BITMAP_SIZE,
): number {
  // Birthday paradox approximation: P ≈ 1 - e^(-n²/2m)
  // где n = количество участников, m = размер bitmap
  const exponent = -(participants * participants) / (2 * bitmapSize);
  return 1 - Math.exp(exponent);
}

/**
 * Рекомендуемый размер bitmap для заданного количества участников
 * с целевой вероятностью коллизии < 1%
 * 
 * @param expectedParticipants - Ожидаемое количество участников
 * @returns Рекомендуемый размер bitmap (в битах)
 */
export function getRecommendedBitmapSize(expectedParticipants: number): number {
  // Для вероятности коллизии < 1%, используем m ≥ n² / (2 * ln(100))
  const minSize = (expectedParticipants * expectedParticipants) / (2 * Math.log(100));
  
  // Округляем до ближайшей степени 2 для удобства
  return Math.pow(2, Math.ceil(Math.log2(minSize)));
}
