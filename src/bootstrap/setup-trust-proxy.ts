import type express from 'express';

export function setupTrustProxy(expressApp: express.Express, isProd: boolean): void {
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) {
    const n = Number(trustProxy);
    expressApp.set('trust proxy', Number.isFinite(n) ? n : trustProxy);
  } else if (isProd) {
    expressApp.set('trust proxy', 1);
  }
}
