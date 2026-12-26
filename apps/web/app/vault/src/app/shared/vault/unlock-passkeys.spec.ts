import { vaultPasskeyDirectory } from './unlock-passkeys';

it('reads the credential directory without opening an authenticator prompt', async () => {
  const credentials = [{ credentialId: 'AQ', combined: true }];
  const fetch = vi.fn().mockResolvedValue(Response.json({ credentials }));
  const get = vi.fn();
  const create = vi.fn();
  const view = { fetch, navigator: { credentials: { get, create } } } as unknown as Window;
  const signal = new AbortController().signal;

  await expect(vaultPasskeyDirectory(view, signal)).resolves.toEqual(credentials);

  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/vault/unlock-passkeys', { signal, cache: 'no-store' });
  expect(get).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});
