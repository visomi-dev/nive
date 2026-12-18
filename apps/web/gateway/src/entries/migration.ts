import './csp-validation';

import {
  custodyRequest,
  custodyVerified,
  readCustody,
  removeVerifiedCustody,
} from '@visomi-stack/web-frontend-db/storage';

const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
let exchange: { nonce: string; owner: string; snapshot: Awaited<ReturnType<typeof readCustody>> } | undefined;
let reading = false;

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (window.parent === window || event.origin !== peer || event.source !== window.parent) {
    return;
  }

  const read = custodyRequest.safeParse(event.data);

  if (read.success && !reading) {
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

  if (verified.success && exchange?.snapshot && exchange.nonce === verified.data.nonce) {
    void removeVerifiedCustody(indexedDB, exchange.owner, exchange.snapshot, verified.data.id).catch(() => undefined);
  }
});
