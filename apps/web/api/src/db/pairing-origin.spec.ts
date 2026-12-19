import type { Request } from 'express';
import { describe, expect, it } from 'vitest';

import { pairingOrigin } from './pairing-origin';

describe('pairing request origin', () => {
  it.each([
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/150.0 Safari/537.36 Edg/150.0', 'desktop', 'Edge', 'Windows'],
    ['Mozilla/5.0 (Linux; Android 15) Chrome/150.0 Mobile Safari/537.36', 'phone', 'Chrome', 'Android'],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Version/18.0 Safari/605.1.15', 'tablet', 'Safari', 'iOS'],
    ['Opera/10.0 (Windows NT 10.0)', 'desktop', 'Opera', 'Windows'],
    ['Mozilla/5.0 (Linux; Android 15) Mobile Chrome/150.0 SamsungBrowser/26.0', 'phone', 'Samsung Internet', 'Android'],
    ['Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0', 'desktop', 'Firefox', 'Linux'],
    ['Mozilla/5.0 (Windows Phone 10.0; Android 6.0) EdgA/150.0 Mobile', 'phone', 'Edge', 'Windows'],
    ['Mozilla/5.0 (X11; CrOS x86_64) Chrome/150.0', 'desktop', 'Chrome', 'ChromeOS'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/18.0 Safari/605.1.15', 'desktop', 'Safari', 'macOS'],
    ['Synthetic runtime', 'unknown', 'unknown', 'unknown'],
  ])('stores only coarse families and the edge country', (agent, device, browser, os) => {
    const headers: Record<string, string> = {
      'user-agent': agent,
      'cf-ipcountry': 'MX',
      'x-forwarded-for': '192.0.2.1',
    };
    const request = { get: (name: string) => headers[name] } as Request;

    expect(pairingOrigin(request)).toEqual({ device, browser, os, country: 'MX', requestedAt: expect.any(String) });
  });

  it.each([undefined, 'XX', 'T1', '192.0.2.1', 'MX,US'])('omits unusable country %s', (country) => {
    const request = { get: (name: string) => (name === 'cf-ipcountry' ? country : undefined) } as Request;

    expect(pairingOrigin(request).country).toBeNull();
  });
});
