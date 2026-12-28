import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { Session } from '../../session/session';
import { AuthHttp } from '../http';

import { ChangeProof } from './change-proof';
import { changeProofStorageKey } from './storage';

function fixture() {
  const storage = new Map<string, string>();
  const history = { state: {} as Record<string, string>, replaceState: vi.fn() };
  const location = { hash: '', pathname: '/en/account', search: '' };
  const navigation = { navigate: vi.fn().mockResolvedValue(true) };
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
      { provide: Router, useValue: navigation },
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
  const launchRef = 'synthetic-launch';

  request.mockResolvedValue({ operationId: 'synthetic-operation', launchRef });
  proof.begin(intent);

  await expect(proof.start(intent, 'passkey')).resolves.toBeNull();

  const verifier = request.mock.calls[0][2].verifier;

  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(launchRef).not.toContain(verifier);
  expect(storage.get(changeProofStorageKey)).toBe(
    JSON.stringify({ intent, proof: { operationId: 'synthetic-operation', verifier } }),
  );

  expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith(['/vault/change-proof'], {
    state: { changeProofLaunch: launchRef },
  });

  cancellation.abort();
  expect(storage.has(changeProofStorageKey)).toBe(false);
  expect(proof.intent()).toBeNull();
});

it('resumes verified proof only in the originating tab and clears history state', () => {
  const { proof, storage, history } = fixture();
  const pending = { intent, proof: { operationId: 'synthetic-operation', verifier: 'synthetic-verifier' } };

  history.state = { changeProofOutcome: 'verified', navigationId: '4' };

  expect(proof.restore(['change-email'])).toEqual({});
  expect(history.replaceState).toHaveBeenCalledWith({ navigationId: '4' }, '');

  storage.set(changeProofStorageKey, JSON.stringify(pending));

  expect(proof.restore(['change-email'])).toEqual({ outcome: 'verified', pending });
  expect(storage.has(changeProofStorageKey)).toBe(false);
});
