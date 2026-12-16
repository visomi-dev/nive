import { currentObservability, HttpError, type HttpOperation } from '@visomi-stack/web-backend-shared';

export async function observeRealtime<T>(
  name: Extract<HttpOperation, `realtime.${string}`>,
  work: () => Promise<T>,
  accepted: (result: T) => boolean = () => true,
): Promise<T> {
  const operation = currentObservability()?.beginRealtime(name);

  try {
    const result = await (operation ? operation.run(work) : work());

    if (operation) {
      const allowed = accepted(result);

      operation.finish(allowed ? 'success' : 'client_error', allowed ? undefined : 403);
    }

    return result;
  } catch (error) {
    const status = HttpError.is(error) ? error.status : undefined;

    operation?.finish(status && status < 500 ? 'client_error' : 'server_error', status);

    throw error;
  }
}
