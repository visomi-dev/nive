import type { PairingOrigin } from '@visomi-stack/shared-db';
import type { Request } from 'express';

export function pairingOrigin(request: Request): PairingOrigin {
  const agent = request.get('user-agent')?.slice(0, 1024) ?? '';
  const country = request.get('cf-ipcountry');

  return {
    device: deviceFamily(agent),
    browser: browserFamily(agent),
    os: osFamily(agent),
    requestedAt: new Date().toISOString(),
    country: country && /^[A-Z]{2}$/.test(country) && !['XX', 'ZZ'].includes(country) ? country : null,
  };
}

function deviceFamily(agent: string): PairingOrigin['device'] {
  if (/iPad|Tablet|Silk/i.test(agent) || (/Android/i.test(agent) && !/Mobile/i.test(agent))) {
    return 'tablet';
  }

  if (/Mobile|iPhone|Windows Phone/i.test(agent)) {
    return 'phone';
  }

  if (/Windows|Macintosh|Linux|CrOS/i.test(agent)) {
    return 'desktop';
  }

  return 'unknown';
}

function browserFamily(agent: string): PairingOrigin['browser'] {
  if (/Edg(?:A|iOS)?\//i.test(agent)) {
    return 'Edge';
  }

  if (/OPR\/|Opera\//i.test(agent)) {
    return 'Opera';
  }

  if (/SamsungBrowser\//i.test(agent)) {
    return 'Samsung Internet';
  }

  if (/Firefox\/|FxiOS\//i.test(agent)) {
    return 'Firefox';
  }

  if (/Chrome\/|CriOS\//i.test(agent)) {
    return 'Chrome';
  }

  if (/Safari\//i.test(agent)) {
    return 'Safari';
  }

  return 'unknown';
}

function osFamily(agent: string): PairingOrigin['os'] {
  if (/Windows Phone/i.test(agent)) {
    return 'Windows';
  }

  if (/Android/i.test(agent)) {
    return 'Android';
  }

  if (/iPad|iPhone|iPod/i.test(agent)) {
    return 'iOS';
  }

  if (/CrOS/i.test(agent)) {
    return 'ChromeOS';
  }

  if (/Windows/i.test(agent)) {
    return 'Windows';
  }

  if (/Macintosh|Mac OS/i.test(agent)) {
    return 'macOS';
  }

  if (/Linux/i.test(agent)) {
    return 'Linux';
  }

  return 'unknown';
}
