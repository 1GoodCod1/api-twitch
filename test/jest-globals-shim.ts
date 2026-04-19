/**
 * Jest ESM: глобальные `jest`, `describe`, … не подставляются в VM modules — пробрасываем вручную.
 */
import * as jestGlobals from '@jest/globals';

Object.assign(globalThis, jestGlobals);
