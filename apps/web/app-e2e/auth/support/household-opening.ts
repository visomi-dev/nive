import type { Page } from '@playwright/test';
import {
  keyDomainId,
  vaultLocalKey,
  vaultProductHeader,
  vaultProductProtocol,
  vaultWorkspacePageSchema,
} from '@visomi-stack/shared-db';

import { expect } from './fixtures';
import { householdSync } from './household';

export async function holdHouseholdWrapperRead(page: Page) {
  const response = await page.request.get('/api/vault/workspaces?includeDeleting=true', {
    headers: { [vaultProductHeader]: vaultProductProtocol },
  });

  expect(response.ok()).toBe(true);

  const listing: unknown = await response.json();
  const { items } = vaultWorkspacePageSchema.parse(listing);
  const household = items.find(({ kind }) => kind === 'family');

  if (!household) {
    throw new Error('The test account has no Household vault');
  }

  const keySuffix = keyDomainId('test-owner', { ...vaultLocalKey(household), generation: 1 }).slice(
    '["test-owner"'.length,
  );

  const gate = await page.evaluateHandle((suffix) => {
    const get = IDBObjectStore.prototype.get;
    const state: { held: boolean; release: (missing: boolean) => void } = { held: false, release: () => undefined };

    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key);

      if (this.name === 'keys' && typeof key === 'string' && key.endsWith(suffix)) {
        IDBObjectStore.prototype.get = get;
        request.addEventListener(
          'success',
          (event) => {
            // Delay delivery of the wrapped record without reading it in the test.
            event.stopImmediatePropagation();
            state.held = true;
            state.release = (missing) => {
              if (missing) {
                Object.defineProperty(request, 'result', { value: undefined });
              }

              request.onsuccess?.call(request, event);
            };
          },
          { capture: true, once: true },
        );
      }

      return request;
    };

    return {
      state,
      release: (missing: boolean) => {
        IDBObjectStore.prototype.get = get;
        state.release(missing);
      },
    };
  }, keySuffix);

  return {
    requested: () => expect.poll(() => gate.evaluate(({ state }) => state.held), householdSync).toBe(true),
    devices: `**/tenants/${household.tenantId}/scopes/${household.scopeId}/domains/private-resources/devices`,
    release: (missing = false) => gate.evaluate(({ release }, omit) => release(omit), missing),
  };
}
