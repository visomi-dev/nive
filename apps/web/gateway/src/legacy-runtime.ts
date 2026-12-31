const reads = new Set(['/auth/session', '/vault/policy', '/vault/workspaces']);

const writes = new Set([
  '/auth/logout',
  '/vault/agent/device-approval/request',
  '/vault/agent/device-approval/status',
  '/vault/agent/device-approval/consume',
  '/vault/agent/device-approval/cancel',
  '/vault/workspaces/setup',
  '/telemetry/runtime',
]);

// These are the private-resources routes used by the published runtime.
const resource = /^\/vault\/tenants\/[a-f0-9-]{36}\/scopes\/[a-f0-9-]{36}\/domains\/private-resources(\/.*)$/;

export function runtimeApi(method: string, path: string): boolean {
  const operation = resource.exec(path)?.[1] ?? '';

  switch (method) {
    case 'GET':
      return reads.has(path) || /^\/devices(?:\/pairing\/[a-f0-9-]{36}(?:\/code)?|\/household\/self)?$/.test(operation);
    case 'POST':
      return (
        writes.has(path) ||
        /^\/(?:payment-reminders|sync\/(?:pull|push|checkpoint)|devices\/(?:request|bootstrap|approve|household\/participants)|devices\/pairing(?:\/[a-f0-9-]{36}\/code)?)$/.test(
          operation,
        )
      );
    case 'DELETE':
      return /^\/devices\/pairing\/[a-f0-9-]{36}$/.test(operation);
    default:
      return false;
  }
}
