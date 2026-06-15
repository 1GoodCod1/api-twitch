/**
 * Загрузчик и менеджер Lua-скриптов для Redis
 * Загружает скрипты при старте приложения и кеширует их SHA1 хеши
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';

/** ESM: нет __dirname; плюс dev (исходники) vs prod (бандл в dist/). */
function resolveLuaScriptsDir(): string {
  const cwd = process.cwd();
  const fromSrc = path.join(cwd, 'src', 'redis', 'lua-scripts');
  if (fs.existsSync(fromSrc)) {
    return fromSrc;
  }
  try {
    const bundleDir = path.dirname(fileURLToPath(import.meta.url));
    const nextToBundle = path.join(bundleDir, 'redis', 'lua-scripts');
    if (fs.existsSync(nextToBundle)) {
      return nextToBundle;
    }
  } catch {
    /* import.meta.url недоступен в крайних окружениях */
  }
  const fromDist = path.join(cwd, 'dist', 'redis', 'lua-scripts');
  if (fs.existsSync(fromDist)) {
    return fromDist;
  }
  return fromSrc;
}

export interface LuaScript {
  name: string;
  script: string;
  sha: string | null;
}

export class LuaScriptLoader {
  private scripts: Map<string, LuaScript> = new Map();
  private scriptsDir: string;

  constructor() {
    this.scriptsDir = resolveLuaScriptsDir();
  }

  /**
   * Загружает все Lua-скрипты из директории
   */
  loadScripts(): void {
    const scriptFiles = [
      'check-and-register-participant.lua',
      'check-and-register-dual.lua',
      'check-participation.lua',
      'pubg-register.lua',
      'pubg-register-batch.lua',
    ];

    for (const filename of scriptFiles) {
      const scriptPath = path.join(this.scriptsDir, filename);
      
      if (!fs.existsSync(scriptPath)) {
        console.warn(`Lua script not found: ${scriptPath}`);
        continue;
      }

      const script = fs.readFileSync(scriptPath, 'utf8');
      const name = filename.replace('.lua', '');

      this.scripts.set(name, {
        name,
        script,
        sha: null,
      });
    }

    console.log(`Loaded ${this.scripts.size} Lua scripts`);
  }

  /**
   * Регистрирует все скрипты в Redis (вычисляет и кеширует SHA1)
   */
  async registerScripts(redis: Redis): Promise<void> {
    for (const [name, scriptObj] of this.scripts.entries()) {
      try {
        const sha = await redis.script('LOAD', scriptObj.script) as string;
        scriptObj.sha = sha;
        console.log(`Registered Lua script: ${name} (SHA: ${sha.substring(0, 8)}...)`);
      } catch (error) {
        console.error(`Failed to register Lua script ${name}:`, error);
        throw error;
      }
    }
  }

  /**
   * Получает SHA1 хеш скрипта по имени
   */
  getScriptSha(name: string): string | null {
    const script = this.scripts.get(name);
    return script?.sha || null;
  }

  /**
   * Получает исходный код скрипта по имени
   */
  getScriptSource(name: string): string | null {
    const script = this.scripts.get(name);
    return script?.script || null;
  }

  /**
   * Выполняет скрипт через EVALSHA с автоматическим fallback на EVAL
   */
  async evalScript(
    redis: Redis,
    scriptName: string,
    keys: string[],
    args: (string | number)[],
  ): Promise<unknown> {
    const sha = this.getScriptSha(scriptName);
    
    if (!sha) {
      throw new Error(`Lua script not found: ${scriptName}`);
    }

    try {
      // Пытаемся выполнить через EVALSHA (быстрее)
      return await redis.evalsha(sha, keys.length, ...keys, ...args);
    } catch (error: unknown) {
      // Если скрипт не найден в Redis (например, после рестарта),
      // выполняем через EVAL и перезагружаем
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('NOSCRIPT')) {
        const script = this.getScriptSource(scriptName);
        if (!script) {
          throw new Error(`Lua script source not found: ${scriptName}`);
        }
        
        // Выполняем через EVAL
        const result = await redis.eval(script, keys.length, ...keys, ...args);
        
        // Перезагружаем SHA для будущих вызовов
        const newSha = await redis.script('LOAD', script) as string;
        const scriptObj = this.scripts.get(scriptName);
        if (scriptObj) {
          scriptObj.sha = newSha;
        }
        
        return result;
      }
      
      throw error;
    }
  }

  /**
   * Проверяет, все ли скрипты загружены в Redis
   */
  async checkScripts(redis: Redis): Promise<boolean> {
    const shas = Array.from(this.scripts.values())
      .map((s) => s.sha)
      .filter((sha): sha is string => sha !== null);

    if (shas.length === 0) {
      return false;
    }

    const results = await redis.script('EXISTS', ...shas) as number[];
    return results.every((exists: number) => exists === 1);
  }
}

// Singleton instance
let loaderInstance: LuaScriptLoader | null = null;

export function getLuaScriptLoader(): LuaScriptLoader {
  if (!loaderInstance) {
    loaderInstance = new LuaScriptLoader();
    loaderInstance.loadScripts();
  }
  return loaderInstance;
}
