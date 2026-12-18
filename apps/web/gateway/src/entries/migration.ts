import './csp-validation';

import {
  custodyRequest,
  custodyVerified,
  encodeCustodyReply,
  readCustody,
  removeVerifiedCustody,
} from '@visomi-stack/web-frontend-db/storage';

const peer = document.querySelector<HTMLMetaElement>('meta[name="peer-origin"]')!.content;
const opener: Window | null = window.opener;
let exchange: { nonce: string; owner: string; snapshot: Awaited<ReturnType<typeof readCustody>> } | undefined;

if (opener && window.top === window) {
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.origin !== peer || event.source !== opener) {
      return;
    }

    const read = custodyRequest.safeParse(event.data);

    if (read.success && !exchange) {
      const { owner, nonce } = read.data;

      exchange = { owner, nonce, snapshot: null };
      void readCustody(indexedDB, owner, location.origin)
        .then((snapshot) => {
          const payload = encodeCustodyReply(snapshot, nonce);

          exchange = { owner, nonce, snapshot: payload ? snapshot : null };
          opener.postMessage(payload ?? '', peer);
        })
        .catch(() => opener.postMessage('', peer));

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
          opener.postMessage({ action: 'complete', nonce }, peer);
        }
      })
      .catch(() => undefined);
  });

  opener.postMessage('custody-ready', peer);
}
