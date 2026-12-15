import { sendRuntimeActivity } from './telemetry-transport';

void Promise.resolve()
  .then(() => sendRuntimeActivity(process.env['NIVE_RUNTIME_DIR'] ?? '', JSON.parse(process.argv[2] ?? '')))
  .catch(() => undefined);
