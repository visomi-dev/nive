import { describe, expect, it, vi } from 'vitest';

import { requestPersistentStorage } from './request-persistent-storage';

function documentWithStorage(
  storage?: Partial<StorageManager>,
  sessionStorage = { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() },
): Document {
  const document = window.document.implementation.createHTMLDocument();

  Object.defineProperty(document, 'defaultView', { value: { navigator: { storage }, sessionStorage } });

  return document;
}

describe('requestPersistentStorage', () => {
  it('checks for persistence and skips the request when storage is already persistent', async () => {
    const persisted = vi.fn().mockResolvedValue(true);
    const persist = vi.fn();
    const session = { getItem: vi.fn(), setItem: vi.fn() };

    await requestPersistentStorage(documentWithStorage({ persisted, persist }, session));

    expect(persisted).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
    expect(session.getItem).not.toHaveBeenCalled();
    expect(session.setItem).not.toHaveBeenCalled();
  });

  it.each([true, false])('requests persistence and handles a browser result of %s', async (granted) => {
    const persisted = vi.fn().mockResolvedValue(false);
    const persist = vi.fn().mockResolvedValue(granted);
    const session = { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() };

    await expect(
      requestPersistentStorage(documentWithStorage({ persisted, persist }, session)),
    ).resolves.toBeUndefined();

    expect(persisted).toHaveBeenCalledBefore(session.getItem);
    expect(session.setItem).toHaveBeenCalledBefore(persist);
    expect(persist).toHaveBeenCalledOnce();
  });

  it('checks persistence and skips the prompt when this tab session already asked', async () => {
    const persisted = vi.fn().mockResolvedValue(false);
    const persist = vi.fn();
    const session = { getItem: vi.fn().mockReturnValue('1'), setItem: vi.fn() };

    await requestPersistentStorage(documentWithStorage({ persisted, persist }, session));

    expect(persisted).toHaveBeenCalledBefore(session.getItem);
    expect(session.setItem).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('skips the optional request if it cannot write the tab-session marker', async () => {
    const persisted = vi.fn().mockResolvedValue(false);
    const persist = vi.fn();
    const session = {
      getItem: vi.fn().mockReturnValue(null),
      setItem: vi.fn(() => {
        throw new DOMException('Storage is disabled', 'SecurityError');
      }),
    };

    await expect(
      requestPersistentStorage(documentWithStorage({ persisted, persist }, session)),
    ).resolves.toBeUndefined();

    expect(session.setItem).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
  });

  it.each(['persisted', 'persist'] as const)('ignores a rejection from %s', async (method) => {
    const storage = { persisted: vi.fn().mockResolvedValue(false), persist: vi.fn().mockResolvedValue(true) };

    storage[method].mockRejectedValue(new TypeError('Storage is disabled'));

    await expect(requestPersistentStorage(documentWithStorage(storage))).resolves.toBeUndefined();

    expect(storage[method]).toHaveBeenCalledOnce();
  });

  it('tolerates a missing or incomplete storage API', async () => {
    const persisted = vi.fn();

    await expect(requestPersistentStorage(documentWithStorage())).resolves.toBeUndefined();

    await expect(requestPersistentStorage(documentWithStorage({ persisted }))).resolves.toBeUndefined();

    expect(persisted).not.toHaveBeenCalled();
  });

  it('runs once per document even when the vault is reopened during the check', async () => {
    const persisted = vi.fn().mockResolvedValue(false);
    const persist = vi.fn().mockResolvedValue(false);
    const document = documentWithStorage({ persisted, persist });

    await Promise.all([requestPersistentStorage(document), requestPersistentStorage(document)]);

    await requestPersistentStorage(document);

    expect(persisted).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();

    await requestPersistentStorage(documentWithStorage({ persisted, persist }));

    expect(persist).toHaveBeenCalledTimes(2);
  });
});
