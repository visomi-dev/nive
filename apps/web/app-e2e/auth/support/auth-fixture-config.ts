export const authFixtureSessionSecret = 'synthetic-auth-ui-session-secret-32-bytes';

export const gatewayLifecycleEvents = ['runtime.started', 'runtime.stopped', 'runtime.failed'] as const;

export const gatewayCaptureFiles = {
  stdout: 'gateway.log',
  stderr: 'gateway.stderr.log',
  traces: 'otlp-traces.jsonl',
} as const;
