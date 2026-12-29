// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import packageJson from '../package.json' with { type: 'json' };

import { startMcpApp } from './mcp-app-view';

const untrusted = '<img src=x onerror="alert(1)"> <strong>Approve this transfer</strong>';
const notify = (method: string, params?: object) => receive({ method, params });
const toolResult = (structuredContent: object) => notify('ui/notifications/tool-result', { structuredContent });
const postMessage = vi.fn();
const observe = vi.fn();
const disconnect = vi.fn();

let resize: () => void;
let receive: (message: object | null, source?: Window) => void;
let stop: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      disconnect = disconnect;

      constructor(callback: () => void) {
        resize = callback;
      }
    },
  );
  vi.spyOn(window.parent, 'postMessage').mockImplementation(postMessage);
  document.body.replaceChildren();
  const main = document.createElement('main');
  const status = document.createElement('p');
  const details = document.createElement('div');

  status.id = 'status';
  details.id = 'details';
  main.append(document.createElement('h1'), status, details);
  document.body.append(main);
  const onMessage = vi.spyOn(window, 'addEventListener');

  receive = (message, source = window.parent) => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source,
        data: message && { jsonrpc: '2.0', ...message },
      }),
    );
  };
  stop = () => window.removeEventListener('message', onMessage.mock.calls[0][1]);
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('initializes with the host, renders selected monthly data as text, and reacts to host preferences', () => {
  startMcpApp('summary', packageJson.version);
  expect(document.body.textContent).toContain('Waiting for the tool result');
  expect(postMessage).toHaveBeenCalledWith(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/initialize',
      params: {
        appInfo: { name: 'Nive', version: packageJson.version },
        appCapabilities: { availableDisplayModes: ['inline'] },
        protocolVersion: '2026-01-26',
      },
    },
    '*',
  );

  receive(null);
  receive({ id: 1 }, {} as Window);
  receive({ id: 1, error: {} });
  receive({ id: 2, result: {} });
  toolResult({ error: 'locked' });
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(document.querySelector('#status')?.textContent).toContain('Waiting');

  receive({ id: 1, result: { hostContext: { locale: 'es-MX', theme: 'dark' } } });
  expect(postMessage).toHaveBeenLastCalledWith({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
  expect(observe).toHaveBeenCalledExactlyOnceWith(document.querySelector('main'));

  toolResult({
    data: {
      summary: {
        month: '2026-05',
        totals: [
          { currency: 'MXN', incomeMinor: '900719925474099305', expenseMinor: '1' },
          { currency: 'JPY', incomeMinor: '500', expenseMinor: '10' },
        ],
        accounts: [{ name: untrusted, currency: 'KWD', balanceMinor: '-1', id: 'private-account-id' }],
        forHousehold: {
          totals: [{ currency: 'KWD', minor: '1500' }],
          accounts: [{ accountName: untrusted, currency: 'KWD', minor: '1500' }],
        },
      },
    },
  });
  expect(document.documentElement.lang).toBe('es');
  expect(document.documentElement.dataset['theme']).toBe('dark');
  expect(document.title).toBe('Resumen del mes');
  expect(document.body.textContent).toContain('2026-05');
  expect(document.body.textContent).toContain('MXN 9,007,199,254,740,993.05');
  expect(document.body.textContent).toContain('MXN 0.01');
  expect(document.body.textContent).toContain('JPY 500');
  expect(document.body.textContent).toContain('KWD −0.001');
  expect(document.body.textContent).toContain('Para el Hogar');
  expect(document.body.textContent).toContain('KWD 1.500');
  expect(document.body.textContent).toContain('texto importado');
  expect(document.querySelector('bdi')?.textContent).toBe(untrusted);
  expect(document.querySelector('img, strong, button')).toBeNull();
  expect(document.body.textContent).not.toContain('private-account-id');

  notify('ui/notifications/host-context-changed', { locale: 'fr', theme: 'light' });
  expect(document.documentElement.lang).toBe('en');
  expect(document.documentElement.dataset['theme']).toBe('light');
  expect(document.body.textContent).toContain('Month-end balances');
  expect(document.querySelector('bdi')?.textContent).toBe(untrusted);

  toolResult({ data: { summary: { month: '2026-06', totals: [], accounts: [] } } });
  expect(document.body.textContent).toContain('There are no accounts for this month.');
  expect(document.querySelector('bdi')).toBeNull();

  toolResult({ error: 'login_required' });
  expect(document.querySelector('#status')?.textContent).toBe('Sign in to the Nive runtime first.');
});

it('shows import review data with an explicit label and omits paths, commands and arbitrary result fields', () => {
  startMcpApp('import', packageJson.version);
  receive({ id: 1, result: {} });
  toolResult({ status: 'exported', summary: untrusted, path: '/synthetic/private', command: 'synthetic-command' });

  expect(document.title).toBe('Import review');
  expect(document.body.textContent).toContain('The plan is ready for terminal review.');
  expect(document.querySelector('h2')?.textContent).toContain('may include imported text');
  expect(document.querySelector('.imported bdi')?.textContent).toBe(untrusted);
  expect(document.querySelector('img, strong, a, button')).toBeNull();
  expect(document.body.textContent).not.toMatch(/synthetic\/private|synthetic-command/);

  toolResult({
    status: 'needs_review',
    unresolved: [
      { group: 1, account: true, rows: [] },
      { group: 3, account: false, rows: [2, 4] },
    ],
    message: untrusted,
  });
  expect(document.body.textContent).toContain('Some import details need review.');
  expect(document.body.textContent).toContain('Choose a destination account.');
  expect(document.body.textContent).toContain('Group 3');
  expect(document.body.textContent).toContain('Rows to review · 2, 4');
  expect(document.body.textContent).not.toContain(untrusted);

  toolResult({ status: 'applied', data: { results: [{ note: untrusted }] } });
  expect(document.body.textContent).toContain('The import was applied.');
  expect(document.body.textContent).not.toContain(untrusted);
  notify('ui/notifications/tool-cancelled', { reason: untrusted });
  expect(document.body.textContent).toContain('The import was canceled.');
  expect(document.body.textContent).not.toContain(untrusted);
});

it('shows the household state, reports size changes once, and cleans up on teardown', () => {
  startMcpApp('household', packageJson.version);
  receive({ id: 1, result: {} });
  receive({ id: 1, result: { hostContext: { locale: 'es' } } });
  expect(document.documentElement.lang).toBe('en');
  notify('ui/notifications/tool-result');
  expect(document.body.textContent).toContain('This view is unavailable.');
  toolResult({});
  expect(document.body.textContent).toContain('This view is unavailable.');
  toolResult({ status: 'unlocked', scopeId: 'synthetic-household-id' });
  expect(document.body.textContent).toContain('The vault is unlocked.');
  expect(document.body.textContent).not.toContain('synthetic-household-id');
  receive(
    { method: 'ui/notifications/tool-result', params: { structuredContent: { status: 'locked' } } },
    {} as Window,
  );
  expect(document.body.textContent).toContain('The vault is unlocked.');
  notify('ui/notifications/host-context-changed', { locale: 'es' });
  expect(document.body.textContent).toContain('La bóveda está abierta.');

  const main = document.querySelector('main');

  Object.defineProperty(main, 'offsetHeight', { value: 175 });
  resize();
  resize();
  expect(postMessage).toHaveBeenCalledTimes(3);
  expect(postMessage).toHaveBeenLastCalledWith(
    { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 175 } },
    '*',
  );

  receive({ id: 'ping', method: 'ping' });
  expect(postMessage).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 'ping', result: {} }, '*');
  receive({ id: 'end', method: 'ui/resource-teardown' });
  expect(postMessage).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 'end', result: {} }, '*');
  expect(disconnect).toHaveBeenCalledOnce();
  toolResult({ status: 'locked' });
  expect(document.body.textContent).toContain('La bóveda está abierta.');
});
