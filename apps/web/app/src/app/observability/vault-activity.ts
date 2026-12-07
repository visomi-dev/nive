import { activityFailure, type BrowserTelemetry } from './browser-telemetry';

import type { BrowserOutcome, PrfOutputs, VaultPhase, VaultTemperature } from '@visomi-stack/web-shared-observability';

export function vaultPhase(telemetry: BrowserTelemetry | null, phase: VaultPhase) {
  const timer = telemetry?.timer();

  return (outcome: BrowserOutcome, temperature?: VaultTemperature, prfOutputs?: PrfOutputs) =>
    void timer?.({
      kind: 'vault_phase',
      phase,
      outcome,
      ...(temperature && { temperature }),
      ...(prfOutputs && { prfOutputs }),
    });
}

export function vaultCeremony(telemetry: BrowserTelemetry) {
  let click: ReturnType<typeof vaultPhase> | undefined = vaultPhase(telemetry, 'click_to_webauthn');

  return {
    click(): void {
      click = vaultPhase(telemetry, 'click_to_webauthn');
    },
    credentials(view: Window, temperature: VaultTemperature): CredentialsContainer {
      const credentials = view.navigator.credentials;

      if (!credentials) {
        return credentials;
      }

      async function observe<T extends Credential | null>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        click?.('success', temperature);
        click = undefined;
        const timer = telemetry.timer();

        if (!timer) {
          return call();
        }

        let credential: T;

        try {
          const result = await call();

          credential = result;
        } catch (error) {
          void timer({
            kind: 'vault_phase',
            phase: 'webauthn_result',
            outcome: activityFailure(error, signal),
            temperature,
            prfOutputs: 'none',
          });

          throw error;
        }

        void timer(() => ({
          kind: 'vault_phase',
          phase: 'webauthn_result',
          outcome: credential ? 'success' : 'error',
          temperature,
          prfOutputs: outputCount(credential),
        }));

        return credential;
      }

      return {
        get: (options) => observe(() => credentials.get(options), options?.signal),
        create: (options) => observe(() => credentials.create(options), options?.signal),
        preventSilentAccess: credentials.preventSilentAccess?.bind(credentials),
        store: credentials.store?.bind(credentials),
      };
    },
  };
}

export type VaultCeremony = ReturnType<typeof vaultCeremony>;

function outputCount(credential: Credential | null): PrfOutputs {
  try {
    const output = (credential as PublicKeyCredential | null)?.getClientExtensionResults().prf?.results;

    if (output?.first) {
      return output.second ? 'both' : 'first';
    }

    return 'none';
  } catch {
    return 'none';
  }
}
