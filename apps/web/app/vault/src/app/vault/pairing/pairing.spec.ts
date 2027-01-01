import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, type TestRequest } from '@angular/common/http/testing';
import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter, type UrlTree } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { vaultPolicy, legacyVaultProduct, niveVaultProduct } from '@visomi-stack/shared-db';
import { BehaviorSubject, of } from 'rxjs';

import { ExampleVaultDevices } from '../../db/example-vault-devices/example-vault-devices';
import { vaultReviewParams, type VaultTarget } from '../../db/vault-contracts';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { DatabaseHttp } from '../../shared/db/http';

import { VaultPairing } from './pairing';

@Component({ selector: 'app-example-vault-devices', template: '' })
class PairingApproval {
  readonly target = input.required<VaultTarget>();
  readonly rpId = input.required<string>();
  readonly backed = input.required<boolean>();
  readonly review = input<string>();
  readonly recover = input.required<boolean>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Match the approval component's template input.
  readonly returnLink = input<UrlTree>(undefined, { alias: 'return-link' });
}

const tenantId = '10000000-0000-4000-8000-000000000001';
const scopeId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const policyUrl = '/api/vault/policy';

it.each([
  {
    failure: 'HTTP 429',
    fail: (request: TestRequest) =>
      request.flush(
        { error: 'rate_limited' },
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '0' },
        },
      ),
  },
  {
    failure: 'no connection',
    fail: (request: TestRequest) => request.error(new ProgressEvent('error')),
  },
])('offers a manual retry after $failure and opens the same approval', async ({ fail }) => {
  const session = new AbortController();
  const queryParamMap = convertToParamMap(vaultReviewParams({ tenantId, scopeId, requestId }));
  const queryParams = new BehaviorSubject(queryParamMap);
  const otherScope = '10000000-0000-4000-8000-000000000004';

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      DatabaseHttp,
      {
        provide: Session,
        useValue: { full: () => true, cancellation: () => session.signal, operationVersion: () => 0 },
      },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap, fragment: null }, queryParamMap: queryParams, fragment: of(null) },
      },
    ],
  }).overrideComponent(VaultPairing, {
    remove: { imports: [ExampleVaultDevices], providers: [VaultWorkspaces] },
    add: {
      imports: [PairingApproval],
      providers: [
        {
          provide: VaultWorkspaces,
          useValue: {
            resolveTarget: async (address: Omit<VaultTarget, 'product'>) => ({
              ...address,
              product: address.scopeId === otherScope ? niveVaultProduct : legacyVaultProduct,
            }),
          },
        },
      ],
    },
  });

  const fixture = TestBed.createComponent(VaultPairing);
  const http = TestBed.inject(HttpTestingController);
  const host: HTMLElement = fixture.nativeElement;

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')).toBeNull();

  fail(http.expectOne(policyUrl));

  expect(host.querySelector('h1')?.textContent.trim()).toBe('Link a device');

  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent.trim()).toBe(
      'We couldn’t open your vault. Try again later.',
    ),
  );

  http.expectNone(policyUrl);

  const retry = host.querySelector('button')!;

  expect(retry.textContent.trim()).toBe('Try again');

  retry.click();

  await fixture.whenStable();

  expect(retry.getAttribute('aria-disabled')).toBe('true');

  http.expectOne(policyUrl).flush({
    policy: vaultPolicy(legacyVaultProduct),
    origin: location.origin,
    rpId: location.hostname,
    objectBackups: true,
  });

  await vi.waitFor(() => expect(host.querySelector('app-example-vault-devices')).not.toBeNull());

  const approval: PairingApproval = fixture.debugElement.query(By.directive(PairingApproval)).componentInstance;

  expect(approval.review()).toBe(requestId);
  expect(approval.target()).toEqual({ tenantId, scopeId, objectId: scopeId, product: legacyVaultProduct });
  expect(host.querySelector('[role="alert"]')).toBeNull();

  queryParams.next(convertToParamMap(vaultReviewParams({ tenantId, scopeId: otherScope, requestId })));

  await vi.waitFor(() => {
    const otherApproval: PairingApproval | undefined = fixture.debugElement.query(
      By.directive(PairingApproval),
    )?.componentInstance;

    expect(otherApproval?.target()).toEqual({
      tenantId,
      scopeId: otherScope,
      objectId: otherScope,
      product: niveVaultProduct,
    });
  });

  http.verify();
});
