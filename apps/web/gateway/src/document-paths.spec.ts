import { publicVaultFragment, vaultDocument, vaultDocumentReturn } from './document-paths';

it('accepts fixed Personal document paths and keeps private selectors out of handoff redirects', () => {
  const id = '10000000-0000-4000-8000-000000000001';
  const detail = '/es/personal/movements/detail';

  expect(vaultDocument(detail)).toBe(true);
  expect(vaultDocument('/es/menu')).toBe(true);
  expect(vaultDocument('/en/menu/security')).toBe(true);
  expect(vaultDocument('/en/menu/preferences')).toBe(true);
  expect(vaultDocument('/en/menu/unknown')).toBe(false);
  expect(vaultDocument(`/es/personal/movements/${id}`)).toBe(false);
  expect(vaultDocumentReturn(`${detail}?day=2026-12-24&schedule=monthly&id=${id}#${id}`)).toBe(
    `${detail}?day=2026-12-24&schedule=monthly`,
  );
  expect(vaultDocumentReturn(`${detail}?day=${id}&schedule=${id}&setup=web#${id}`)).toBe(detail);
  expect(vaultDocumentReturn(`/es/personal/movements/${id}#${id}`)).toBe('');
  expect(vaultDocumentReturn('/es/personal?setup=local&entry=welcome')).toBe('/es/personal?setup=local&entry=welcome');
  expect(vaultDocumentReturn(`/es/personal/?setup=local&entry=${id}`)).toBe('/es/personal/?setup=local');
  expect(vaultDocumentReturn('/es/personal?setup=web')).toBe('/es/personal?setup=web');
  expect(vaultDocumentReturn('/es/security')).toBe('/es/security');
});

it('accepts fixed Household documents and keeps private entry selectors out of handoff', () => {
  const id = '10000000-0000-4000-8000-000000000001';
  const detail = '/es/household/expenses/detail';
  const scope = '10000000-0000-4000-8000-000000000002';

  expect(vaultDocument(detail)).toBe(true);
  expect(vaultDocument('/en/household/settings')).toBe(true);
  expect(vaultDocument(`${detail}/${id}`)).toBe(false);
  expect(vaultDocumentReturn(`${detail}?entry=${id}#expense-${id}`)).toBe(detail);
  expect(vaultDocumentReturn(`${detail}?tenantId=${scope}&scopeId=${scope}&entry=${id}#expense-${id}`)).toBe(
    `${detail}?tenantId=${scope}&scopeId=${scope}`,
  );
});

it('carries only the existing scoped Household backup parameters through handoff', () => {
  const backup = '/es/household/settings/backup';
  const id = '10000000-0000-4000-8000-000000000001';
  const scope = `tenantId=${id}&scopeId=${id}`;

  expect(vaultDocumentReturn(`${backup}?tenantId=${id}`)).toBe(backup);
  expect(vaultDocumentReturn(`/es/household/invite?${scope}`)).toBe('/es/household/invite');
  expect(vaultDocumentReturn(`${backup}?${scope}&backup=new`)).toBe(`${backup}?${scope}&backup=new`);
  expect(vaultDocumentReturn(`${backup}?${scope}&backup=${id}`)).toBe(`${backup}?${scope}&backup=${id}`);
  expect(vaultDocumentReturn(`${backup}?${scope}&backup=other`)).toBe(`${backup}?${scope}`);
  expect(vaultDocumentReturn(`/es/household?${scope}&backup=new`)).toBe(`/es/household?${scope}`);
});

it('keeps public vault settings in the handoff and strips private selection fragments', () => {
  for (const path of [
    '/es/vault/passkeys/create',
    '/es/vault/devices',
    '/en/vault/words/unlock',
    '/es/vault/delete',
    '/en/household/settings/devices',
  ]) {
    expect(vaultDocument(path)).toBe(true);
    expect(vaultDocumentReturn(`${path}?unexpected=private#vault=private`)).toBe(path);
  }

  const legacyTarget = new URLSearchParams({
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    objectId: '33333333-3333-4333-8333-333333333333',
  });

  expect(vaultDocumentReturn(`/en/vault/devices?${legacyTarget}&entry=private#vault=private`)).toBe(
    `/en/vault/devices?${legacyTarget}`,
  );

  expect(vaultDocument('/es/vault/delete/private')).toBe(false);
  expect(publicVaultFragment('/es/vault/pairing', '#vault-local-methods')).toBe(true);
  expect(publicVaultFragment('/es/vault/pairing', '#vault=private')).toBe(false);
  expect(publicVaultFragment('/es/vault/passkeys', '#vault-local-methods')).toBe(false);
});
