import { createHash } from 'node:crypto';
import { request } from 'node:https';

import { generateRequestDetails } from 'web-push';

import type { WebPushConfig } from './config';
import type { PushRegistration } from './contract';
import { pushEndpoint } from './endpoint';

export type PushNotice = { v: 1; kind: 'test' } | { v: 1; kind: 'job-finished' | 'job-waiting'; job: string };

type PushRequest = ReturnType<typeof generateRequestDetails>;
type PushTransport = (url: URL, details: PushRequest) => Promise<number>;
export type PushSender = (
  config: WebPushConfig,
  subscription: Pick<PushRegistration, 'endpoint' | 'keys'>,
  notice: PushNotice,
) => Promise<number>;

function postPush(url: URL, { method, headers, body }: PushRequest): Promise<number> {
  return new Promise((resolve, reject) => {
    // One HTTPS POST with an absolute deadline covering DNS, connection and response headers.
    const outgoing = request(url, { method, headers, agent: false, signal: AbortSignal.timeout(5000) }, (response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });

    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

export async function sendPush(
  config: WebPushConfig,
  subscription: Pick<PushRegistration, 'endpoint' | 'keys'>,
  notice: PushNotice,
  transport: PushTransport = postPush,
): Promise<number> {
  const url = pushEndpoint(subscription.endpoint);

  if (!url) {
    return 0;
  }

  const topic = createHash('sha256')
    .update(notice.kind)
    .update('job' in notice ? notice.job : '')
    .digest('base64url')
    .slice(0, 32);

  return transport(
    url,
    generateRequestDetails({ ...subscription, endpoint: url.href }, JSON.stringify(notice), {
      vapidDetails: config,
      TTL: 24 * 60 * 60,
      topic,
      urgency: notice.kind === 'job-waiting' ? 'high' : 'normal',
    }),
  );
}
