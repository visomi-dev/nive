import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';

import { normalizeEmail } from '../email/normalization';
import { AUTH_CONFIG, freshMaxAge, type AuthConfig } from '../shared/config';
import { Flows, unavailable } from '../shared/flows';
import { lockSession, principal } from '../shared/identity';
import { Factors, establishedReplacementFactor, type Factor } from '../totp/service';

import { combinedPasskey, linkedGoogle } from './recovery-eligibility';

const { users, flows } = authSchema;
const purpose = 'passkey_recovery';
const missingUser = '00000000-0000-0000-0000-000000000000';

export class PasskeyRecovery {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly flows = inject(Flows);
  private readonly factors = inject(Factors);

  async request(sid: string, input: string, locale: MailLocale) {
    const email = normalizeEmail(input);
    const minute = await this.flows.takeLimit('passkey-recovery-minute', email, 1, 60_000);
    const budget = minute && this.flows.takeLimit('passkey-recovery-delivery', email, 5);
    const deliver = await budget;
    const { flow, code } = await this.database.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(users)
        .where(and(eq(users.email, email), isNotNull(users.emailVerifiedAt)))
        .for('update');
      const id = user?.id ?? missingUser;
      const old = await combinedPasskey(tx, id, this.config.vaultRpId);
      const google = await linkedGoogle(tx, id);
      const factor = await this.factors.active(tx, id);
      const eligible = deliver && user && old && !user.passwordHash && !google;

      await lockSession(tx, sid);

      // A suppressed resend on the same browser must not burn its last delivered code.
      if (deliver) {
        await tx
          .update(flows)
          .set({ consumedAt: new Date() })
          .where(and(eq(flows.sessionId, sid), eq(flows.purpose, purpose), isNull(flows.consumedAt)));
      }

      return this.flows.issue(
        tx,
        sid,
        purpose,
        {
          email,
          userId: eligible ? user.id : null,
          authVersion: eligible ? user.authVersion : null,
          data: { recoveryCredentialId: eligible ? old.id : undefined, factorId: eligible ? factor?.id : undefined },
          // A dummy flow still has a code hash, but cannot authorize a replacement.
          attempts: deliver ? 0 : 5,
        },
        true,
      );
    });

    setImmediate(() => {
      if (flow.userId) {
        void this.flows.deliver(flow, code, locale).catch(() => undefined);
      }
    });

    return { flowId: flow.id, expiresAt: flow.expiresAt.toISOString() };
  }

  async verify(sid: string, flowId: string, code: string, factor?: Factor) {
    const reserved = await this.flows.reserve(sid, flowId, purpose);

    this.flows.code(reserved, code);

    return this.database.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, reserved.userId ?? missingUser))
        .for('update');
      const flow = await this.flows.locked(tx, sid, flowId, purpose);

      if (!user?.emailVerifiedAt || user.email !== flow.email || user.authVersion !== flow.authVersion) {
        throw unavailable();
      }

      const old = await combinedPasskey(tx, user.id, this.config.vaultRpId);

      const google = await linkedGoogle(tx, user.id);

      if (!old || old.id !== flow.data.recoveryCredentialId || user.passwordHash || google) {
        throw unavailable();
      }

      const active = await this.factors.active(tx, user.id);

      if (active?.id !== flow.data.factorId) {
        throw unavailable();
      }

      if (active) {
        if (!establishedReplacementFactor(active, sid)) {
          throw unavailable();
        }

        await this.factors.verify(tx, user, factor);
      }

      await this.flows.consume(tx, flow);

      const { flow: operation } = await this.flows.issue(
        tx,
        sid,
        'replace_passkey',
        {
          userId: user.id,
          authVersion: user.authVersion,
          email: user.email,
          data: { replacement: { oldId: old.id, proof: 'recovery', factorId: active?.id, state: 'proven' } },
          expiresAt: new Date(Date.now() + freshMaxAge),
        },
        false,
      );

      return { operation, user: principal(user, 'recovery', operation.id, 'passkey-recovery') };
    });
  }
}
