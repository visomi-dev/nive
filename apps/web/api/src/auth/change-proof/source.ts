import { combinedPasskey, linkedGoogle } from '../passkeys/recovery-eligibility';
import type { AuthConfig } from '../shared/config';
import type { Transaction, User } from '../shared/identity';
import { activeTotp, establishedReplacementFactor } from '../totp/factor';

import type { ChangeProofMethod } from './contract';

type ProofIdentity = { user: User; sid: string; verifiedAt: Date; sessionFactor?: string };

export async function proofSource(
  tx: Transaction,
  config: AuthConfig,
  { user, sid, verifiedAt, sessionFactor }: ProofIdentity,
  method: ChangeProofMethod,
  action: string,
): Promise<{ source?: string; waiting?: boolean }> {
  if (method === 'passkey') {
    const key = await combinedPasskey(tx, user.id, config.vaultRpId);

    return { source: key?.id };
  }

  const password = Boolean(user.passwordHash);

  if (!password) {
    const google = config.googleClientId && linkedGoogle(tx, user.id);
    const linked = await google;

    if (!linked) {
      return {};
    }
  }

  const enrollment = await activeTotp(tx, user.id);

  if (method === 'totp') {
    if (!enrollment || !config.totpKey) {
      return {};
    }

    if (!establishedReplacementFactor(enrollment, sid, sessionFactor)) {
      return { waiting: true };
    }

    return { source: enrollment.id };
  }

  const authenticatorChange = action === 'setup-totp' || action === 'remove-totp';

  if (action === 'regenerate-recovery-codes' || (password && enrollment && !authenticatorChange)) {
    return {};
  }

  return { source: verifiedAt.toISOString() };
}
