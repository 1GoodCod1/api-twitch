import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DEV_TOKEN_ENCRYPTION_KEY_FALLBACK } from '../../bootstrap/bootstrap.constants.js';

const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'enc:v1:';

@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);
  private readonly key: Buffer;

  constructor(configService: ConfigService) {
    const isProd =
      configService.get<boolean>('app.isProd') === true ||
      configService.get<string>('NODE_ENV') === 'production';
    let raw = configService.get<string>('TOKEN_ENCRYPTION_KEY')?.trim();
    if (!raw) {
      if (isProd) {
        throw new Error(
          'TOKEN_ENCRYPTION_KEY is required (32 bytes, base64 or hex)',
        );
      }
      this.logger.warn(
        'TOKEN_ENCRYPTION_KEY is not set — using dest fallback. Set a real key before encrypting production tokens.',
      );
      raw = DEV_TOKEN_ENCRYPTION_KEY_FALLBACK;
    }
    this.key = CryptoService.decodeKey(raw);
    if (this.key.length !== KEY_BYTES) {
      throw new Error(
        `TOKEN_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes, got ${this.key.length}`,
      );
    }
  }

  private static decodeKey(raw: string): Buffer {
    if (/^[0-9a-fA-F]+$/.test(raw) && raw.length === KEY_BYTES * 2) {
      return Buffer.from(raw, 'hex');
    }
    return Buffer.from(raw, 'base64');
  }

  /** Шифрует строку. Результат: `enc:v1:<iv_b64>:<tag_b64>:<ct_b64>`. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGO, this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return (
      PREFIX +
      iv.toString('base64') +
      ':' +
      tag.toString('base64') +
      ':' +
      enc.toString('base64')
    );
  }

  /** Проверяет формат шифротекста по префиксу. */
  isEncrypted(value: string | null | undefined): boolean {
    return typeof value === 'string' && value.startsWith(PREFIX);
  }

  /** Расшифровывает строку, созданную `encrypt`. Бросает при tampering. */
  decrypt(ciphertext: string): string {
    if (!ciphertext.startsWith(PREFIX)) {
      throw new InternalServerErrorException('Token is not encrypted');
    }
    const parts = ciphertext.slice(PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new InternalServerErrorException('Malformed ciphertext');
    }
    const [ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ct = Buffer.from(ctB64, 'base64');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new InternalServerErrorException('Malformed ciphertext');
    }
    try {
      const decipher = createDecipheriv(ALGO, this.key, iv);
      decipher.setAuthTag(tag);
      const dec = Buffer.concat([decipher.update(ct), decipher.final()]);
      return dec.toString('utf8');
    } catch (err) {
      this.logger.error('Failed to decrypt token (auth tag mismatch or wrong key)');
      throw new InternalServerErrorException('Failed to decrypt token');
    }
  }
}
