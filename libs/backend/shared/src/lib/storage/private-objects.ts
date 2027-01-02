import { S3Client } from '@bradenmacdonald/s3-lite-client';

const railwayHost = 't3.storageapi.dev';

export const privateObjectSignatureSeconds = 15;

function privateOrigin(url: URL, environment: string | undefined) {
  const hostname = url.hostname.replace(/\.$/, '');
  const railway = hostname === railwayHost;
  const localHttp =
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && ['test', 'development'].includes(environment ?? '');

  if (
    url.href !== `${url.origin}/` ||
    (url.protocol !== 'https:' && !localHttp) ||
    (railway && url.origin !== `https://${railwayHost}`) ||
    hostname.endsWith(`.${railwayHost}`)
  ) {
    return undefined;
  }

  return { railway };
}

export type PrivateObjects = {
  put: (key: string, body: string | Uint8Array<ArrayBuffer>, issuedAt?: Date) => Promise<boolean>;
  get: (key: string, bytes: number, signal?: AbortSignal) => Promise<Buffer>;
  delete: (key: string, signal?: AbortSignal) => Promise<void>;
};

export class ObjectStorageError extends Error {
  constructor() {
    super('object_storage_unavailable');
  }
}

async function expectStatus(response: Response, status: number) {
  if (response.status === status) {
    return;
  }

  await response.body?.cancel();

  throw new ObjectStorageError();
}

export function createPrivateObjects(environment: NodeJS.ProcessEnv): PrivateObjects | undefined {
  const endpoint = environment['PRIVATE_S3_ENDPOINT'];
  const accessKey = environment['PRIVATE_S3_ACCESS_KEY'];
  const secretKey = environment['PRIVATE_S3_SECRET_KEY'];
  const bucket = environment['PRIVATE_S3_BUCKET'];

  if (
    !endpoint ||
    !URL.canParse(endpoint) ||
    !accessKey ||
    !secretKey ||
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)
  ) {
    return undefined;
  }

  const url = new URL(endpoint);
  const configuration = privateOrigin(url, environment['NODE_ENV']);

  if (!configuration) {
    return undefined;
  }

  const { railway } = configuration;
  const destinationOrigin = railway ? `https://${bucket}.${railwayHost}` : url.origin;
  const client = new S3Client({
    endPoint: url.origin,
    pathStyle: !railway,
    bucket,
    accessKey,
    secretKey,
    region: railway ? 'auto' : 'us-east-1',
  });

  async function request(
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    body?: string | Uint8Array<ArrayBuffer>,
    cancelled?: AbortSignal,
    issuedAt?: Date,
  ) {
    if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(key)) {
      throw new ObjectStorageError();
    }

    const signal = AbortSignal.timeout(4_000);
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };

    if (method === 'PUT') {
      headers['content-type'] = typeof body === 'string' ? 'application/json' : 'application/octet-stream';
      headers['if-none-match'] = '*';
    }

    // Keep the short-lived signature server-side. Native fetch controls cancellation and redirects.
    const signed = await client.getPresignedUrl(method, key, {
      expirySeconds: privateObjectSignatureSeconds,
      extraHeaders: headers,
      requestDate: issuedAt,
    });
    const destination = URL.parse(signed);
    const path = railway ? `/${key}` : `/${bucket}/${key}`;

    if (
      destination?.origin !== destinationOrigin ||
      destination.pathname !== path ||
      destination.username ||
      destination.password ||
      destination.hash ||
      (issuedAt && Date.now() >= issuedAt.getTime() + privateObjectSignatureSeconds * 1_000)
    ) {
      throw new ObjectStorageError();
    }

    return fetch(destination, {
      method,
      headers,
      body,
      signal: cancelled ? AbortSignal.any([signal, cancelled]) : signal,
      redirect: 'error',
    });
  }

  return {
    async delete(key, signal) {
      const response = await request('DELETE', key, undefined, signal);

      await expectStatus(response, 204);

      await response.body?.cancel();
    },
    async put(key, body, issuedAt) {
      const response = await request('PUT', key, body, undefined, issuedAt);

      if (response.status !== 412 && response.status !== 409) {
        await expectStatus(response, 200);
      }

      await response.body?.cancel();

      return response.status === 200;
    },
    async get(key, bytes, signal) {
      const response = await request('GET', key, undefined, signal);

      await expectStatus(response, 200);

      const stream = response.body;

      if (!stream) {
        throw new ObjectStorageError();
      }

      const reader = stream.getReader();

      try {
        const encoding = response.headers.get('content-encoding') ?? 'identity';

        if (encoding !== 'identity' || response.headers.get('content-length') !== String(bytes)) {
          throw new ObjectStorageError();
        }

        const chunks: Uint8Array[] = [];
        let length = 0;

        for (;;) {
          const result = await reader.read();

          if (result.done) {
            break;
          }

          length += result.value.length;

          if (length > bytes) {
            throw new ObjectStorageError();
          }

          chunks.push(result.value);
        }

        if (length !== bytes) {
          throw new ObjectStorageError();
        }

        return Buffer.concat(chunks, length);
      } finally {
        await reader.cancel().catch(() => undefined);

        reader.releaseLock();
      }
    },
  };
}
