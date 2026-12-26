import { enrollVaultPasskey } from './unlock-passkeys';

it.each([
  { kind: 'combined', credential: { credentialId: 'AQ', combined: true } },
  { kind: 'vault-only', credential: { credentialId: 'AQ' } },
])('does not start creation when a $kind credential is already registered', async ({ credential }) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ credentials: [credential] }));
  const create = vi.fn();
  const view = { fetch, navigator: { credentials: { create } } } as unknown as Window;

  await expect(enrollVaultPasskey(view, new AbortController().signal)).rejects.toMatchObject({
    code: 'passkey-not-registered',
  });

  expect(fetch).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});
