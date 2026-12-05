import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolvePorts } from '../ports';

import { checkoutRoot } from './ports.cjs';

afterEach(() => vi.unstubAllEnvs());

describe('checkout ports', () => {
  it('derives a repeatable block from the real checkout path', () => {
    vi.stubEnv('DEV_PORT_BASE', undefined);

    const resolved = resolvePorts();

    expect(resolvePorts(join(checkoutRoot, 'apps', '..'))).toEqual(resolved);
    expect(resolved.base).toBeGreaterThanOrEqual(12000);
    expect(resolved.base).toBeLessThanOrEqual(29888);
    expect(Number(resolved.base) % 32).toBe(0);

    const otherRoots = ['apps', 'libs', 'tools'].map((path) => resolvePorts(join(checkoutRoot, path)));

    expect(otherRoots.every(({ composeProject }) => composeProject !== resolved.composeProject)).toBe(true);
    expect(otherRoots.some(({ base }) => base !== resolved.base)).toBe(true);
  });

  it('takes the numeric environment override without changing the Compose project', () => {
    vi.stubEnv('DEV_PORT_BASE', '31000');

    const resolved = resolvePorts();

    expect(resolved).toMatchObject({
      base: 31000,
      ports: { dev: 31000, postgres: 31007, e2eAuth: 31013, browser: 31017, mailpit: 31018, testLocalAgent: 31019 },
      composeProject: resolvePorts(checkoutRoot, 'legacy').composeProject,
    });
    expect(new Set(Object.values(resolved.ports)).size).toBe(Object.keys(resolved.ports).length);
  });

  it('keeps the legacy ports when explicitly selected by CI', () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('DEV_PORT_BASE', 'legacy');

    expect(resolvePorts().ports).toMatchObject({
      dev: 8080,
      postgres: 5432,
      redis: 6379,
      minio: 9000,
      minioConsole: 9001,
      e2eApp: 4202,
      e2eAppGateway: 4203,
      e2eAuth: 4204,
      e2eApi: 3307,
      e2eGateway: 3317,
      e2eSite: 3320,
      browser: 9300,
      mailpit: 18025,
      testLocalAgent: 43871,
    });
  });

  it.each(['1024', '65504'])('keeps all ports in range at base %s', (base) => {
    const ports = Object.values(resolvePorts(checkoutRoot, base).ports);

    expect(Math.min(...ports)).toBeGreaterThanOrEqual(1024);
    expect(Math.max(...ports)).toBeLessThanOrEqual(65535);
  });

  it.each(['1023', '65505', '12000.5', '0x3000', ' 12000', 'invalid', ''])('rejects invalid base %j', (base) => {
    expect(() => resolvePorts(checkoutRoot, base)).toThrow('DEV_PORT_BASE');
  });
});
