import { afterEach, expect, it, vi } from 'vitest';

import { createBackupObjects } from './s3-backup';

const env = {
  NODE_ENV: 'test',
  PRIVATE_S3_ENDPOINT: 'http://127.0.0.1:8333',
  PRIVATE_S3_ACCESS_KEY: 'synthetic',
  PRIVATE_S3_SECRET_KEY: 'synthetic',
  PRIVATE_S3_BUCKET: 'synthetic-bucket',
};

afterEach(() => vi.unstubAllGlobals());

it('keeps vault reads and writes as strings and accepts missing storage configuration', async () => {
  expect(createBackupObjects({})).toBeUndefined();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const storage = createBackupObjects(env)!;

  vi.stubGlobal('fetch', fetch);
  fetch.mockResolvedValueOnce(new Response(''));
  fetch.mockResolvedValueOnce(new Response('abc', { headers: { 'content-length': '3' } }));
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

  await expect(storage.put('vault-backups/scope/object', 'abc')).resolves.toBeUndefined();

  await expect(storage.get('vault-backups/scope/object', 3)).resolves.toBe('abc');

  await expect(storage.delete('vault-backups/scope/object')).resolves.toBeUndefined();

  storage.close();
});

it('keeps the vault error code for rejected writes and propagates transport failures', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const storage = createBackupObjects(env)!;
  const failure = new Error('synthetic transport failure');

  vi.stubGlobal('fetch', fetch);
  fetch.mockResolvedValueOnce(new Response(null, { status: 412 }));
  fetch.mockRejectedValueOnce(failure);

  await expect(storage.put('vault-backups/scope/object', 'abc')).rejects.toMatchObject({
    status: 503,
    code: 'vault_backup_unavailable',
  });

  await expect(storage.delete('vault-backups/scope/object')).rejects.toBe(failure);
});
