const requestedDocuments = new WeakSet<Document>();
const requestedKey = 'nive:storage-persistence-requested';

export async function requestPersistentStorage(document: Document): Promise<void> {
  if (requestedDocuments.has(document)) {
    return;
  }

  requestedDocuments.add(document);

  try {
    const view = document.defaultView;
    const storage = view?.navigator.storage;

    if (!view || typeof storage?.persisted !== 'function' || typeof storage.persist !== 'function') {
      return;
    }

    const persisted = await storage.persisted();

    if (persisted) {
      return;
    }

    const session = view.sessionStorage;

    if (session.getItem(requestedKey) !== null) {
      return;
    }

    session.setItem(requestedKey, '1');

    await storage.persist();
  } catch {
    // Opening the vault and saving data can proceed with best-effort storage.
  }
}
