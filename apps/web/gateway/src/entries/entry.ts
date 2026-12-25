import './csp-validation';

import { z } from 'zod';

import { publicVaultFragment, vaultDocumentReturn, vaultDocument } from '../document-paths';

const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
const locale = document.documentElement.lang === 'es' ? 'es' : 'en';
const surface = document.querySelector<HTMLMetaElement>('meta[name="handoff-target"]')?.content;
const returning = location.pathname !== '/handoff/send';
const fromVault = Boolean(document.querySelector('meta[name="handoff-source"][content="vault"]'));
const authDestination = fromVault && surface === 'auth';
const onAuth = fromVault ? returning && authDestination : !returning;
const api = onAuth ? '/auth' : '/api/auth';
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const proofKey = 'nive:handoff-verifier';
const returnKey = 'nive:handoff-return';
const intentKey = 'nive:handoff-intent';

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

async function post(path: string, body: object) {
  const session = await fetch(`${api}/session`, { cache: 'no-store' });
  const value: unknown = await session.json();
  const { csrfToken } = z.object({ csrfToken: z.string().min(1) }).parse(value);
  const response = await fetch(`${api}/handoff/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error('handoff_failed');
  }

  return response.json() as Promise<unknown>;
}

function destination(): string {
  return safePath(new URL(location.href).searchParams.get('returnTo'));
}

function safePath(requested: string | null): string {
  if (!requested?.startsWith(`/${locale}/`) || requested.includes('\\')) {
    return `/${locale}/`;
  }

  const url = new URL(vaultDocumentReturn(requested), location.origin);

  const account =
    /^\/(en|es)\/(?:account|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?|admin\/observability)\/?$/;

  if (authDestination) {
    const allowed = /^\/(en|es)\/auth\/(?:device-approval|passkeys\/enroll|sign-in)\/?$/;

    return url.origin === location.origin && allowed.test(url.pathname) && !url.hash
      ? url.pathname + url.search
      : `/${locale}/auth/sign-in`;
  }

  const allowed = surface === 'vault' ? vaultDocument(url.pathname) : account.test(url.pathname);

  const fragmentAllowed = !url.hash || (surface === 'vault' && publicVaultFragment(url.pathname, url.hash));

  return url.origin === location.origin && allowed && fragmentAllowed
    ? url.pathname + url.search + url.hash
    : `/${locale}/`;
}

function navigate(route: string, hash?: string, returnTo?: string) {
  const target = new URL(route, location.origin);

  target.searchParams.set('lang', locale);

  if (fromVault) {
    target.searchParams.set('from', 'vault');
  }

  if (route === '/handoff/return' && surface) {
    target.searchParams.set('to', surface);
  }

  if (returnTo) {
    target.searchParams.set('returnTo', returnTo);
  }

  if (hash) {
    target.hash = hash;
  }

  const link = document.createElement('a');

  link.href = target.href;
  link.className = 'continue';
  link.textContent = locale === 'es' ? 'Abre Nive' : 'Open Nive';
  document.querySelector('main')!.append(link);
  location.replace(target);
}

async function start() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const intent = fromVault && location.hash ? location.hash.slice(1) : '';
  const proof = intent ? JSON.stringify([verifier, intent]) : verifier;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proof));

  sessionStorage.setItem(intentKey, intent);

  sessionStorage.setItem(proofKey, verifier);
  sessionStorage.setItem(returnKey, destination());
  navigate('/handoff/send', base64url(new Uint8Array(hash)), destination());
}

async function send() {
  if (!location.hash) {
    navigate('/handoff/send', undefined, destination());

    return;
  }

  const challenge = takeFragment();
  const issued = await post('issue', { challenge, target: peer });
  const { handoffCode } = z.object({ handoffCode: secret }).parse(issued);

  navigate('/handoff/return', handoffCode);
}

async function exchange() {
  const code = takeFragment();
  const verifier = secret.parse(sessionStorage.getItem(proofKey));
  const returnTo = sessionStorage.getItem(returnKey);

  const intent = sessionStorage.getItem(intentKey);

  sessionStorage.removeItem(proofKey);
  sessionStorage.removeItem(returnKey);
  sessionStorage.removeItem(intentKey);

  await post('exchange', { code, verifier, ...(intent && { intent }) });

  location.replace(safePath(returnTo));
}

function takeFragment(): string {
  const value = location.hash.slice(1);

  history.replaceState(null, '', location.pathname + location.search);

  return secret.parse(value);
}

function failed() {
  const link = document.createElement('a');

  const target = new URL(`/${locale}/auth/sign-in`, returning ? peer : location.origin);

  target.searchParams.set('returnTo', destination());
  link.href = target.href;
  link.textContent = locale === 'es' ? 'Entrar' : 'Sign in';

  const heading = document.querySelector('h1')!;

  heading.textContent = locale === 'es' ? 'No pudimos continuar' : "We couldn't continue";
  document.title = `${heading.textContent} · Nive`;
  document.querySelector('progress')!.replaceWith(link);
}

const run = new Map([
  ['/handoff/start', start],
  ['/handoff/send', send],
  ['/handoff/return', exchange],
]).get(location.pathname);

// Start in a new task after load so consecutive handoff documents finish their own navigation first.
window.addEventListener('load', () => window.setTimeout(() => void run?.().catch(failed)), { once: true });
