export const authFixtureSessionSecret = 'synthetic-auth-ui-session-secret-32-bytes';

export function formerVaultOrigin(origin: string): string {
  const url = new URL(origin);

  url.hostname = 'vault.nive.localhost';

  return url.origin;
}

export const gatewayLifecycleEvents = ['runtime.started', 'runtime.stopped', 'runtime.failed'] as const;

export const gatewayCaptureFiles = {
  stdout: 'gateway.log',
  stderr: 'gateway.stderr.log',
  traces: 'otlp-traces.jsonl',
} as const;
