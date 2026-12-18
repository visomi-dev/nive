import './csp-validation';

import {
  custodyReady,
  custodyRequest,
  custodyVerified,
  readCustody,
  removeVerifiedCustody,
} from '@visomi-stack/web-frontend-db/storage';

const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
const ready = custodyReady.safeParse({ action: 'ready', nonce: location.hash.slice(1) });
let exchange: { nonce: string; owner: string; snapshot: Awaited<ReturnType<typeof readCustody>> } | undefined;
let reading = false;

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!ready.success || window.parent === window || event.origin !== peer || event.source !== window.parent) {
    return;
  }

  const read = custodyRequest.safeParse(event.data);

  if (read.success && read.data.nonce === ready.data.nonce && !reading) {
    reading = true;
    const { owner, nonce } = read.data;

    void readCustody(indexedDB, owner, location.origin)
      .catch(() => null)
      .then((snapshot) => {
        exchange = { owner, nonce, snapshot };
        window.parent.postMessage({ action: 'snapshot', nonce, snapshot }, peer);
      });

    return;
  }

  const verified = custodyVerified.safeParse(event.data);

  if (!verified.success || !exchange?.snapshot || exchange.nonce !== verified.data.nonce) {
    return;
  }

  const { owner, nonce, snapshot } = exchange;

  void removeVerifiedCustody(indexedDB, owner, snapshot, verified.data.id)
    .then((complete) => {
      if (complete) {
        window.parent.postMessage({ action: 'complete', nonce }, peer);
      }
    })
    .catch(() => undefined);
});

if (ready.success && window.parent !== window) {
  window.parent.postMessage(ready.data, peer);
}
