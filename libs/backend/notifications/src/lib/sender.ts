import { createHash } from 'node:crypto';
import { request } from 'node:https';

import { generateRequestDetails } from 'web-push';

import type { WebPushConfig } from './config';
import { pushEndpoint } from './endpoint';

export type PushNotice =
  | { v: 1; kind: 'test' }
  | { v: 1; kind: 'job-finished' | 'job-waiting'; job: string }
  | { v: 1; kind: 'payment'; reference: string };

type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };

type PushRequest = ReturnType<typeof generateRequestDetails>;
type PushTransport = (url: URL, details: PushRequest) => Promise<number>;
export type PushSender = (
  config: WebPushConfig,
  subscription: Subscription,
  notice: PushNotice,
  signal?: AbortSignal,
) => Promise<number>;

function postPush(url: URL, { method, headers, body }: PushRequest, stop?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    // One HTTPS POST with an absolute deadline covering DNS, connection and response headers.
    const timeout = AbortSignal.timeout(5000);
    const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
    const outgoing = request(url, { method, headers, agent: false, signal }, (response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });

    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

export async function sendPush(
  config: WebPushConfig,
  subscription: Subscription,
  notice: PushNotice,
  transport?: PushTransport,
  signal?: AbortSignal,
): Promise<number> {
  const url = pushEndpoint(subscription.endpoint);

  if (!url) {
    return 0;
  }

  const reference = 'reference' in notice ? notice.reference : '';
  const topic = createHash('sha256')
    .update(notice.kind)
    .update('job' in notice ? notice.job : reference)
    .digest('base64url')
    .slice(0, 32);

  const details = generateRequestDetails({ ...subscription, endpoint: url.href }, JSON.stringify(notice), {
    vapidDetails: config,
    TTL: 24 * 60 * 60,
    topic,
    urgency: notice.kind === 'job-waiting' ? 'high' : 'normal',
  });

  return transport ? transport(url, details) : postPush(url, details, signal);
}
