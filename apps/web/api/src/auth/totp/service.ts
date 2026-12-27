import { randomUUID } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';

import { changeProofRequired, type ChangeAuthorization } from '../change-proof/reference';
import { ChangeProof } from '../change-proof/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { unavailable } from '../shared/flows';
import {
  invalidate,
  lockIdentity,
  requireFull,
  updatedPrincipal,
  type Transaction,
  type User,
} from '../shared/identity';
import { digest, matches, token } from '../shared/secrets';

import { activeTotp, verifyTotp } from './factor';
import { decryptSecret, encryptSecret, totpSetup, totpStep } from './secrets';

const { flows, totpEnrollments, recoveryCodes } = authSchema;

export type Factor = { kind: 'email' | 'totp' | 'recovery_code'; code: string };

export { establishedReplacementFactor } from './factor';

export class Factors {
  private readonly database = inject<Database>(DATABASE);
  private readonly changeProof = inject(ChangeProof);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  readonly active = activeTotp;

  async verify(tx: Transaction, user: User, factor?: Factor) {
    if (!factor) {
      throw unavailable();
    }

    const enrollment = await this.active(tx, user.id);

    if (!enrollment) {
      throw unavailable();
    }

    switch (factor.kind) {
      case 'totp': {
        if (!this.config.totpKey) {
          throw new HttpError(503, 'totp_unavailable');
        }

        await verifyTotp(tx, enrollment, this.config.totpKey, factor.code);

        return;
      }
      case 'recovery_code': {
        const candidates = await tx
          .select()
          .from(recoveryCodes)
          .where(and(eq(recoveryCodes.userId, user.id), isNull(recoveryCodes.usedAt)));
        const hash = digest(this.config.secret, `backup:${user.id}`, factor.code.replaceAll('-', '').toUpperCase());
        const candidate = candidates.find((c) => matches(c.codeHash, hash));

        if (!candidate) {
          throw unavailable();
        }

        const [consumed] = await tx
          .update(recoveryCodes)
          .set({ usedAt: new Date() })
          .where(and(eq(recoveryCodes.id, candidate.id), isNull(recoveryCodes.usedAt)))
          .returning();

        if (!consumed) {
          throw unavailable();
        }

        return;
      }
      default:
        throw unavailable();
    }
  }

  async setup(sid: string, current: Express.User, authorization?: ChangeAuthorization) {
    requireFull(current);

    if (!this.config.totpKey) {
      throw new HttpError(503, 'totp_unavailable');
    }

    const setup = totpSetup(current.email!);
    const enrollmentId = await this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const proof = await this.changeProof.consumeFor(tx, sid, current, { action: 'setup-totp' }, authorization);
      const active = await this.active(tx, user.id);

      await tx
        .update(flows)
        .set({ data: { ...proof.data, factorId: active?.id } })
        .where(eq(flows.id, proof.id));

      await tx
        .update(totpEnrollments)
        .set({ status: 'revoked' })
        .where(and(eq(totpEnrollments.userId, user.id), eq(totpEnrollments.status, 'pending')));

      await tx.insert(totpEnrollments).values({
        // The pending enrollment shares its ID with the proof that authorized it.
        id: proof.id,
        userId: user.id,
        sessionId: sid,
        authVersion: user.authVersion,
        encryptedSecret: encryptSecret(setup.secret, this.config.totpKey!),
        expiresAt: proof.expiresAt,
      });

      return proof.id;
    });

    return { enrollmentId, ...setup };
  }

  async confirm(sid: string, current: Express.User, id: string, code: string) {
    requireFull(current);

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const [pending] = await tx
        .select()
        .from(totpEnrollments)
        .where(
          and(
            eq(totpEnrollments.id, id),
            eq(totpEnrollments.userId, user.id),
            eq(totpEnrollments.sessionId, sid),
            eq(totpEnrollments.status, 'pending'),
          ),
        )
        .for('update');

      if (pending?.authVersion !== user.authVersion || pending.expiresAt <= new Date() || !this.config.totpKey) {
        throw unavailable();
      }

      const proof = await this.changeProof.continuation(tx, sid, current, { action: 'setup-totp' }, id);
      const active = await this.active(tx, user.id);

      if (proof.data.factorId !== active?.id) {
        throw changeProofRequired();
      }

      const step = await totpStep(decryptSecret(pending.encryptedSecret, this.config.totpKey), code);

      if (step < 0) {
        throw unavailable();
      }

      await tx
        .update(totpEnrollments)
        .set({ status: 'revoked' })
        .where(and(eq(totpEnrollments.userId, user.id), eq(totpEnrollments.status, 'active')));

      await tx
        .update(totpEnrollments)
        .set({ status: 'active', lastStep: step, activatedAt: new Date() })
        .where(eq(totpEnrollments.id, id));

      const codes = await this.replaceCodes(tx, user.id);
      const updated = await invalidate(tx, user.id, sid);

      return { user: updatedPrincipal(updated, current), codes };
    });
  }

  async remove(sid: string, current: Express.User, authorization?: ChangeAuthorization) {
    requireFull(current);

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);

      await this.changeProof.consumeFor(tx, sid, current, { action: 'remove-totp' }, authorization);

      await tx.update(totpEnrollments).set({ status: 'revoked' }).where(eq(totpEnrollments.userId, user.id));

      await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));

      const updated = await invalidate(tx, user.id, sid);

      return updatedPrincipal(updated, current);
    });
  }

  async replaceCodes(tx: Transaction, userId: string) {
    const codes = Array.from({ length: 10 }, token);

    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));

    await tx.insert(recoveryCodes).values(
      codes.map((code) => ({
        id: randomUUID(),
        userId,
        codeHash: digest(this.config.secret, `backup:${userId}`, code),
      })),
    );

    return codes;
  }

  async regenerate(sid: string, current: Express.User, authorization?: ChangeAuthorization) {
    requireFull(current);

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const active = await this.active(tx, user.id);

      if (!active) {
        throw unavailable();
      }

      await this.changeProof.consumeFor(tx, sid, current, { action: 'regenerate-recovery-codes' }, authorization);

      const codes = await this.replaceCodes(tx, user.id);
      const updated = await invalidate(tx, user.id, sid);

      return { user: updatedPrincipal(updated, current), codes };
    });
  }
}
