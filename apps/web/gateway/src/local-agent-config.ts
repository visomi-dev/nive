import { localWebOrigin } from '@nive/finance';

export function configuredLocalAgentOrigin(environment: NodeJS.ProcessEnv): string | undefined {
  if (environment['NODE_ENV'] === 'development' && environment['LOCAL_AGENT'] === '1') {
    return localWebOrigin(environment['AUTH_ORIGIN']);
  }

  return undefined;
}
