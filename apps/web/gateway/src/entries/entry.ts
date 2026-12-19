import './csp-validation';

import { z } from 'zod';

const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
const locale = document.documentElement.lang === 'es' ? 'es' : 'en';
const vault = location.pathname !== '/handoff/send';
const api = vault ? '/api/auth' : '/auth';
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const proofKey = 'nive:handoff-verifier';
const returnKey = 'nive:handoff-return';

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
  const requested = new URL(location.href).searchParams.get('returnTo');

  if (!requested?.startsWith(`/${locale}/`) || requested.includes('\\')) {
    return `/${locale}/`;
  }

  const url = new URL(requested, location.origin);

  return url.pathname.startsWith(`/${locale}/`) ? url.pathname + url.search : `/${locale}/`;
}

function navigate(route: string, hash?: string, returnTo?: string) {
  const target = new URL(route, peer);

  target.searchParams.set('lang', locale);

  if (returnTo) {
    target.searchParams.set('returnTo', returnTo);
  }

  if (hash) {
    target.hash = hash;
  }

  location.replace(target);
}

async function start() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));

  sessionStorage.setItem(proofKey, verifier);
  sessionStorage.setItem(returnKey, destination());
  navigate('/handoff/send', base64url(new Uint8Array(hash)));
}

async function send() {
  if (!location.hash) {
    navigate('/handoff/start', undefined, destination());

    return;
  }

  const challenge = takeFragment();
  const issued = await post('issue', { challenge });
  const { handoffCode } = z.object({ handoffCode: secret }).parse(issued);

  navigate('/handoff/return', handoffCode);
}

async function exchange() {
  const code = takeFragment();
  const verifier = secret.parse(sessionStorage.getItem(proofKey));
  const returnTo = sessionStorage.getItem(returnKey);

  sessionStorage.removeItem(proofKey);
  sessionStorage.removeItem(returnKey);

  await post('exchange', { code, verifier });

  location.replace(returnTo ?? `/${locale}/`);
}

function takeFragment(): string {
  const value = location.hash.slice(1);

  history.replaceState(null, '', location.pathname + location.search);

  return secret.parse(value);
}

function failed() {
  const link = document.createElement('a');

  link.href = new URL(`/${locale}/auth/sign-in`, vault ? peer : location.origin).href;
  link.textContent = locale === 'es' ? 'Vuelve a iniciar sesión' : 'Sign in again';
  document.querySelector('main')!.replaceChildren(link);
}

const run = new Map([
  ['/handoff/start', start],
  ['/handoff/send', send],
  ['/handoff/return', exchange],
]).get(location.pathname);

void run?.().catch(failed);
