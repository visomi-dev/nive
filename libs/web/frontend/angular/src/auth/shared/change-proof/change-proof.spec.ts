import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';

import { DocumentNavigation } from '../../../shared/document-navigation';
import { Session } from '../../session/session';
import { AuthHttp } from '../http';

import { captureChangeFragment } from './fragment';
import { ChangeProof } from './change-proof';
import { changeProofStorageKey } from './storage';

function fixture() {
  const storage = new Map<string, string>();
  const history = { state: {}, replaceState: vi.fn() };
  const location = { hash: '', pathname: '/en/account', search: '' };
  const navigation = { start: vi.fn() };
  const cancellation = new AbortController();
  const request = vi.fn();
  const view = {
    location,
    history,
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    isSecureContext: true,
    navigator: { credentials: {} },
    sessionStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  TestBed.configureTestingModule({
    providers: [
      ChangeProof,
      { provide: DOCUMENT, useValue: { defaultView: view } },
      { provide: AuthHttp, useValue: { request } },
      { provide: Session, useValue: { cancellation: () => cancellation.signal } },
      { provide: DocumentNavigation, useValue: navigation },
    ],
  });

  return {
    proof: TestBed.inject(ChangeProof),
    storage,
    location,
    history,
    navigation,
    cancellation,
    request,
    view: view as unknown as Window,
  };
}

const intent = { action: 'change-email', target: 'synthetic@example.test' } as const;

it('keeps the passkey verifier in the originating tab and removes it when the account changes', async () => {
  const { proof, navigation, storage, request, cancellation } = fixture();
  const launchUrl = 'https://vault.example.test/en/vault/change-proof#synthetic-launch';

  request.mockResolvedValue({ operationId: 'synthetic-operation', launchUrl });
  proof.begin(intent);

  await expect(proof.start(intent, 'passkey')).resolves.toBeNull();

  const verifier = request.mock.calls[0][2].verifier;

  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(launchUrl).not.toContain(verifier);
  expect(storage.get(changeProofStorageKey)).toBe(
    JSON.stringify({ intent, proof: { operationId: 'synthetic-operation', verifier } }),
  );

  expect(navigation.start).toHaveBeenCalledOnce();

  cancellation.abort();
  expect(storage.has(changeProofStorageKey)).toBe(false);
  expect(proof.intent()).toBeNull();
});

it('removes a returned completion from history before handing it to the originating screen', () => {
  const { proof, storage, location, history, view } = fixture();
  const fragment = 'x'.repeat(43);
  const pending = { intent, proof: { operationId: 'synthetic-operation', verifier: 'synthetic-verifier' } };

  location.hash = `#${fragment}`;

  captureChangeFragment(view);

  expect(proof.restore(['change-email'])).toEqual({ fragment, pending: undefined });
  expect(history.replaceState).toHaveBeenCalledWith({}, '', '/en/account');

  storage.set(changeProofStorageKey, JSON.stringify(pending));

  captureChangeFragment(view);

  expect(proof.restore(['change-email'])).toEqual({ fragment, pending });
  expect(storage.has(changeProofStorageKey)).toBe(false);
});
