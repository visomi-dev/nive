import { expect, type BrowserContext, type Page, type Request, type Response, type TestInfo } from '@playwright/test';

export function firstDocument(page: Page, url: string) {
  return page.waitForResponse(
    (response) =>
      response.url() === url &&
      response.request().isNavigationRequest() &&
      response.request().redirectedFrom() === null,
  );
}

export async function expectAuthenticatedDocument(
  page: Page,
  info: TestInfo,
  url: string,
  note: string,
  navigate: () => Promise<unknown>,
) {
  const pathname = new URL(url).pathname;
  const home = pathname.endsWith('/home');
  const cookies = await page.context().cookies(url);
  const hasSessionCookie = cookies.some((cookie) => cookie.name === 'visomi.sid');
  const documentUrl = url.split('#', 1)[0];
  const document = firstDocument(page, documentUrl);
  let documentReceived = false;
  const policyRequests = new Set<Request>();
  let policyStatus: number | undefined;
  const traceRequest = (request: Request) => {
    if (documentReceived && new URL(request.url()).pathname === '/api/vault/policy') {
      policyRequests.add(request);
    }
  };
  const traceResponse = (response: Response) => {
    if (response.url() === documentUrl && response.request().isNavigationRequest()) {
      documentReceived = true;
    }

    if (policyRequests.has(response.request())) {
      policyStatus = response.status();
    }
  };

  page.on('request', traceRequest);
  page.on('response', traceResponse);

  try {
    const [first] = await Promise.all([document, navigate()]);
    const location = first.headers()['location'];
    const destination = location ? new URL(location, url) : null;
    let html = '';

    if (first.status() === 200) {
      const body = await first.text();

      html = body;
    }

    const ssr = readTransferredAccess(html);
    const vaultRoute = pathname.endsWith('/vault/unlock') ? 'vault-unlock' : 'vault';
    const route = home ? 'home' : vaultRoute;
    const redirect = destination?.pathname.endsWith('/auth/sign-in') ? 'sign-in' : 'other';

    await info.attach(`document-${route}`, {
      body: JSON.stringify({
        route,
        initialStatus: first.status(),
        sessionCookieInJar: hasSessionCookie,
        ssr,
        destination: destination ? redirect : 'same-route',
        returnToHome: destination?.searchParams.get('returnTo') === '/home',
      }),
      contentType: 'application/json',
    });

    expect(first.status()).toBe(200);
    expect(location).toBeUndefined();
    expect(first.headers()['cache-control']).toBe('no-store, no-transform');
    expect(hasSessionCookie).toBe(true);
    expect(ssr).toBe('full');
    expect(html.includes('<app-authenticated-layout')).toBe(true);
    expect(html.includes(note)).toBe(false);

    const browser = await hydrationSession(page);

    await info.attach(`hydration-${route}`, { body: JSON.stringify(browser), contentType: 'application/json' });

    expect(browser).toEqual({ status: 200, access: 'full' });

    if (!home) {
      await expect.poll(() => policyStatus).toBe(200);
    }
  } finally {
    page.off('request', traceRequest);
    page.off('response', traceResponse);
  }
}

type SessionEvidence = { status: number; access: 'full' | 'anonymous' | 'other' | 'unavailable' };

type ObservedWindow = Window & { firstSessionRead?: SessionEvidence };

// Observe the first real session fetch in each new document. Browser protocol bodies can be evicted on reload.
export async function observeHydration(context: BrowserContext) {
  await context.addInitScript(() => {
    const view = window as ObservedWindow;
    const fetch = window.fetch.bind(window);
    let observed = false;

    window.fetch = (input, init) => {
      const result = fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);

      if (!observed && url.origin === location.origin && /^\/(?:api\/)?auth\/session$/.test(url.pathname)) {
        observed = true;
        let status = 0;

        void result
          .then(async (response) => {
            status = response.status;

            if (!response.ok) {
              view.firstSessionRead = { status: response.status, access: 'unavailable' };

              return;
            }

            const body = await response.clone().json();
            let access: 'full' | 'anonymous' | 'other' = 'other';

            if (body?.authenticated && body.access === 'full' && body.user?.emailVerified) {
              access = 'full';
            } else if (body?.authenticated === false && body.access === 'anonymous') {
              access = 'anonymous';
            }

            view.firstSessionRead = { status: response.status, access };
          })
          .catch(() => {
            // Keep the HTTP status if the fetch succeeded and the cloned body failed to read.
            view.firstSessionRead = { status, access: 'unavailable' };
          });
      }

      return result;
    };
  });
}

export async function hydrationSession(page: Page) {
  const observed = await page.waitForFunction(() => (window as ObservedWindow).firstSessionRead);

  return observed.jsonValue();
}

function classifySession(session?: {
  access?: string;
  authenticated?: boolean;
  user?: { emailVerified?: boolean } | null;
}) {
  if (session?.access === 'full' && session.authenticated && session.user?.emailVerified) {
    return 'full';
  }

  return session?.access === 'anonymous' && session.authenticated === false ? 'anonymous' : 'other';
}

function readTransferredAccess(html: string) {
  const state = html.match(/<script\b[^>]*\bid="[^"]+-state"[^>]*>([^<]*)<\/script>/)?.[1];
  const initial = state && JSON.parse(state)['auth-initial-session'];

  return initial?.available ? classifySession(initial.session) : 'unavailable';
}
