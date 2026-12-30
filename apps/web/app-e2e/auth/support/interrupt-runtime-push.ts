import { appendFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';

export const interruptRuntimePushFile = 'interrupt-vault-push';

if (basename(process.argv[1] ?? '') === 'agent.mjs') {
  const directory = process.env['NIVE_RUNTIME_DIR']!;
  const file = join(directory, interruptRuntimePushFile);
  const origin = new URL(process.env['NIVE_WEB_ORIGIN']!).origin;
  const fetch = globalThis.fetch;
  let unanswered: string | undefined;

  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    if (url.origin !== origin || !url.pathname.endsWith('/sync/push') || !existsSync(file)) {
      return fetch(input, init);
    }

    const body = init?.body;

    if (typeof body !== 'string') {
      throw new Error('fixture_sync_body_missing');
    }

    if (unanswered === undefined) {
      unanswered = body;
      appendFileSync(file, 'lost\n');

      throw new TypeError('fixture_interrupted_vault_push');
    }

    if (body !== unanswered) {
      throw new Error('fixture_sync_retry_changed');
    }

    const response = await fetch(input, init);

    if (response.ok) {
      const request = JSON.parse(body) as { head: { cursor: number }; writes: unknown[] };
      const data = await response.clone().json();
      const receipt = data as { protocol: number; cursor: number };

      const writeCount = request.writes.length;

      if (writeCount > 0 && receipt.protocol === 2 && receipt.cursor === request.head.cursor + writeCount) {
        appendFileSync(file, 'retried and accepted once\n');
      }
    }

    return response;
  };
}
