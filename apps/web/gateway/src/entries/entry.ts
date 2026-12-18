import './csp-validation';

import { z } from 'zod';

type GoogleIdentity = {
  initialize: (options: {
    client_id: string;
    nonce: string;
    callback: (value: { credential: string }) => void;
  }) => void;
  renderButton: (target: HTMLElement, options: { type: 'standard'; size: 'large'; locale: string }) => void;
};

const sessionSchema = z.object({ csrfToken: z.string().min(1) });
const pendingSchema = z.object({ clientId: z.string(), nonce: z.string(), flowId: z.uuid() });
const resultSchema = z.union([
  z.object({ flowId: z.uuid(), factor: z.literal('email') }),
  z.object({ handoffCode: z.string() }),
]);
const secretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
const content = document.querySelector('main')!;
const locale = document.documentElement.lang === 'es' ? 'es' : 'en';
const signIn = `/app/${locale}/auth/sign-in`;
const proofKey = 'nive:google-handoff-verifier';
const returnKey = 'nive:google-handoff-return';

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

async function session() {
  const response = await fetch('/api/auth/session', { cache: 'no-store' });

  const body: unknown = await response.json();

  return sessionSchema.parse(body).csrfToken;
}

async function post(path: string, csrf: string, body: object) {
  const response = await fetch(`/api/auth/google/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, 'x-auth-locale': locale },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error('google_sign_in_failed');
  }

  return response.json() as Promise<unknown>;
}

function failed() {
  const link = document.createElement('a');

  link.href = new URL(signIn, location.pathname === '/auth/google' ? peer : location.origin).href;
  link.textContent = locale === 'es' ? 'Vuelve a iniciar sesión' : 'Sign in again';
  content.replaceChildren(link);
}

async function start() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const target = new URL('/auth/google', peer);
  const destination = new URL(location.href).searchParams.get('returnTo');

  sessionStorage.setItem(proofKey, verifier);

  if (destination?.startsWith(`/app/${locale}/`) && !destination.includes('\\')) {
    sessionStorage.setItem(returnKey, destination);
  } else {
    sessionStorage.removeItem(returnKey);
  }

  target.searchParams.set('lang', locale);
  target.hash = base64url(new Uint8Array(hash));
  location.replace(target);
}

async function exchange() {
  const fragment = location.hash.slice(1);

  history.replaceState(null, '', location.pathname);
  const verifier = secretSchema.parse(sessionStorage.getItem(proofKey));
  const destination = sessionStorage.getItem(returnKey);

  sessionStorage.removeItem(proofKey);
  sessionStorage.removeItem(returnKey);
  const csrf = await session();

  await post('handoff', csrf, { code: secretSchema.parse(fragment), verifier });

  location.replace(destination ?? `/app/${locale}/`);
}

async function google() {
  const handoffChallenge = secretSchema.parse(location.hash.slice(1));

  history.replaceState(null, '', location.pathname + location.search);
  const csrf = await session();
  const started = await post('start', csrf, { intent: 'login' });
  const pending = pendingSchema.parse(started);
  const script = document.createElement('script');

  script.src = 'https://accounts.google.com/gsi/client';

  await new Promise<void>((resolve, reject) => {
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('google_unavailable'));
    document.head.append(script);
  });

  const identity = (window as Window & { google?: { accounts: { id: GoogleIdentity } } }).google?.accounts.id;

  if (!identity) {
    throw new Error('google_unavailable');
  }

  let submitted = false;

  identity.initialize({
    client_id: pending.clientId,
    nonce: pending.nonce,
    callback: ({ credential }) => {
      if (submitted) {
        return;
      }

      submitted = true;
      void post('complete', csrf, { flowId: pending.flowId, idToken: credential, handoffChallenge })
        .then(complete)
        .catch(failed);
    },
  });

  identity.renderButton(content, { type: 'standard', size: 'large', locale });

  function complete(value: unknown) {
    const result = resultSchema.parse(value);

    if ('handoffCode' in result) {
      const target = new URL('/auth/google/return', peer);

      target.searchParams.set('lang', locale);
      target.hash = secretSchema.parse(result.handoffCode);
      location.replace(target);

      return;
    }

    const form = document.createElement('form');
    const label = document.createElement('label');
    const field = document.createElement('input');
    const submit = document.createElement('button');

    label.textContent = locale === 'es' ? 'Código de tu correo' : 'Code from your email';
    field.autocomplete = 'one-time-code';
    field.inputMode = 'numeric';
    field.pattern = '[0-9]{6}';
    field.required = true;
    submit.textContent = locale === 'es' ? 'Verifica el código' : 'Verify code';
    label.append(field);
    form.append(label, submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit.disabled = true;
      void post('email/verify', csrf, { flowId: result.flowId, code: field.value, handoffChallenge })
        .then(complete)
        .catch(() => {
          field.setCustomValidity(locale === 'es' ? 'Revisa el código.' : 'Check the code.');
          field.reportValidity();
          submit.disabled = false;
        });
    });
    field.addEventListener('input', () => field.setCustomValidity(''));
    content.replaceChildren(form);
    field.focus();
  }
}

const run = new Map([
  ['/auth/google/start', start],
  ['/auth/google/return', exchange],
  ['/auth/google', google],
]).get(location.pathname);

void run?.().catch(failed);
