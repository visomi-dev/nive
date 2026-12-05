type PortService =
  | 'dev'
  | 'site'
  | 'app'
  | 'preview'
  | 'api'
  | 'gateway'
  | 'realtime'
  | 'postgres'
  | 'redis'
  | 'minio'
  | 'minioConsole'
  | 'e2eApp'
  | 'e2eAppGateway'
  | 'e2eAuth'
  | 'e2eApi'
  | 'e2eGateway'
  | 'e2eSite'
  | 'browser'
  | 'mailpit'
  | 'testLocalAgent';

export const checkoutRoot: string;
export function resolvePorts(
  root?: string,
  override?: string,
): {
  base: number | 'legacy';
  ports: Record<PortService, number>;
  composeProject: string;
};
export function portInUseMessage(port: number, host?: string): string;
export function assertPortAvailable(port: number, host?: string): Promise<void>;
export function playwrightPortCheck(...names: PortService[]): {
  command: string;
  cwd: string;
  wait: { stdout: RegExp };
  timeout: number;
};
