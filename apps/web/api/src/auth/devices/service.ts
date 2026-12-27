import { randomUUID } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, REALTIME_PUBLISHER, type RealtimePublisher } from '@visomi-stack/backend-shared';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';

import { changeProofRequired, type ChangeAuthorization } from '../change-proof/reference';
import { ChangeProof } from '../change-proof/service';
import { normalizeEmail } from '../email/normalization';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import {
  activeMethod,
  lockIdentity,
  lockSession,
  principal,
  requireFullBrowser,
  type Principal,
  type Transaction,
} from '../shared/identity';
import { digest, matches, pin } from '../shared/secrets';
import { requireFresh } from '../shared/security';

const { deviceApprovals, users, flows, sessions } = authSchema;

export async function validateApproval(tx: Transaction, id: string, userId: string, version: number) {
  const [approval] = await tx
    .select()
    .from(deviceApprovals)
    .where(
      and(eq(deviceApprovals.id, id), eq(deviceApprovals.userId, userId), gt(deviceApprovals.expiresAt, new Date())),
    );
  const proof = approval?.approver;

  if (
    !approval ||
    !proof?.changeProofId ||
    !['approved', 'consumed'].includes(approval.status) ||
    proof.version !== version
  ) {
    throw unavailable();
  }

  const [session] = await tx
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.sid, approval.approverSessionId!), isNull(sessions.revokedAt), gt(sessions.expire, new Date())),
    );
  const valid = await activeMethod(tx, { id: userId, ...proof, level: 'full', email: null, emailVerified: true });

  if (!session || !valid) {
    throw unavailable();
  }

  return approval;
}

export class Devices {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly proofs = inject(Flows);
  private readonly changeProof = inject(ChangeProof);
  private readonly realtime = inject<RealtimePublisher>(REALTIME_PUBLISHER, { optional: true });

  async request(sid: string, emailInput: string, kind: (typeof deviceApprovals.$inferSelect)['kind'] = 'browser') {
    const email = normalizeEmail(emailInput);

    await this.proofs.limit('device-request', email, 5);

    const id = randomUUID();
    const userCode = pin();
    const expiresAt = new Date(Date.now() + this.config.flowMaxAge);

    await this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

      await tx.insert(deviceApprovals).values({
        id,
        email,
        kind,
        sessionId: sid,
        codeHash: digest(this.config.secret, `device:${id}`, userCode),
        expiresAt,
      });
    });

    return { requestId: id, userCode, expiresAt };
  }

  async status(sid: string, id: string) {
    const [request] = await this.database
      .select()
      .from(deviceApprovals)
      .where(and(eq(deviceApprovals.id, id), eq(deviceApprovals.sessionId, sid)));

    if (!request) {
      throw unavailable();
    }

    return {
      requestId: id,
      status: request.expiresAt <= new Date() ? 'expired' : request.status,
      expiresAt: request.expiresAt,
    };
  }

  async review(sid: string, current: Express.User, id: string) {
    requireFullBrowser(current);

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const [request] = await tx
        .select()
        .from(deviceApprovals)
        .where(and(eq(deviceApprovals.id, id), eq(deviceApprovals.email, user.email!)));

      if (!request || request.sessionId === sid) {
        throw unavailable();
      }

      const expired = ['pending', 'approved'].includes(request.status) && request.expiresAt <= new Date();

      return {
        requestId: id,
        status: expired ? ('expired' as const) : request.status,
        expiresAt: request.expiresAt,
        kind: request.kind,
      };
    });
  }

  async decide(
    sid: string,
    current: Express.User,
    { requestId: id, userCode: code }: { requestId: string; userCode: string },
    approve: boolean,
    authorization?: ChangeAuthorization,
  ) {
    const full = requireFullBrowser(current);

    if (!approve) {
      requireFresh(current, this.config);
    }

    await this.proofs.limit('device-approve', full.id, 10);

    const approved = await this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const [pending] = await tx
        .select()
        .from(deviceApprovals)
        .where(
          and(
            eq(deviceApprovals.id, id),
            eq(deviceApprovals.status, 'pending'),
            gt(deviceApprovals.expiresAt, new Date()),
            lt(deviceApprovals.attempts, 5),
          ),
        )
        .for('update');

      if (pending?.email !== user.email || pending.sessionId === sid) {
        throw unavailable();
      }

      let proof: Flow | undefined;

      if (approve) {
        const authorized = await this.changeProof.authorize(
          tx,
          { sid, current, origin: authorization?.origin ?? '' },
          { action: 'approve-device', target: { requestId: id, kind: pending.kind } },
          authorization?.proof,
        );

        proof = authorized;
      }

      const attempts = pending.attempts + 1;

      if (!matches(digest(this.config.secret, `device:${id}`, code), pending.codeHash)) {
        await tx.update(deviceApprovals).set({ attempts }).where(eq(deviceApprovals.id, id));

        return false;
      }

      if (proof) {
        await this.proofs.consume(tx, proof, changeProofRequired);
      }

      const [updated] = await tx
        .update(deviceApprovals)
        .set({
          attempts,
          status: approve ? 'approved' : 'denied',
          userId: user.id,
          approverSessionId: sid,
          approver: {
            method: full.method as 'passkey' | 'password' | 'google',
            methodId: full.methodId,
            authenticatedAt: full.authenticatedAt,
            version: user.authVersion,
            changeProofId: proof?.id,
          },
        })
        .where(and(eq(deviceApprovals.id, id), gt(deviceApprovals.expiresAt, new Date())))
        .returning();

      if (!updated) {
        throw unavailable();
      }

      return true;
    });

    if (!approved) {
      throw unavailable();
    }

    this.notifyChange(id);
  }

  async cancel(sid: string, id: string) {
    await this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

      const [updated] = await tx
        .update(deviceApprovals)
        .set({ status: 'cancelled' })
        .where(
          and(
            eq(deviceApprovals.id, id),
            eq(deviceApprovals.sessionId, sid),
            sql`${deviceApprovals.status} IN ('pending','approved')`,
            gt(deviceApprovals.expiresAt, new Date()),
          ),
        )
        .returning();

      if (!updated) {
        throw unavailable();
      }
    });

    this.notifyChange(id);
  }

  async consume(sid: string, id: string, code: string, kind?: 'browser' | 'local-agent'): Promise<Principal> {
    const [reserved] = await this.database
      .update(deviceApprovals)
      .set({ attempts: sql`${deviceApprovals.attempts}+1` })
      .where(
        and(
          eq(deviceApprovals.id, id),
          eq(deviceApprovals.sessionId, sid),
          eq(deviceApprovals.status, 'approved'),
          kind ? eq(deviceApprovals.kind, kind) : undefined,
          gt(deviceApprovals.expiresAt, new Date()),
          lt(deviceApprovals.attempts, 5),
        ),
      )
      .returning();

    if (!reserved || !matches(digest(this.config.secret, `device:${id}`, code), reserved.codeHash)) {
      throw unavailable();
    }

    const result = await this.database.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, reserved.userId!)).for('update');

      await lockSession(tx, sid);

      if (!user) {
        throw unavailable();
      }

      await validateApproval(tx, id, user.id, user.authVersion);

      const [consumed] = await tx
        .update(deviceApprovals)
        .set({ status: 'consumed' })
        .where(and(eq(deviceApprovals.id, id), eq(deviceApprovals.status, 'approved')))
        .returning();

      if (!consumed) {
        throw unavailable();
      }

      if (consumed.kind === 'local-agent') {
        return principal(user, 'local-agent');
      }

      const grantId = randomUUID();

      await tx.insert(flows).values({
        id: grantId,
        userId: user.id,
        authVersion: user.authVersion,
        sessionId: sid,
        purpose: 'enrollment',
        email: user.email,
        data: { factorProven: true, sourceApprovalId: id },
        expiresAt: new Date(Date.now() + this.config.flowMaxAge),
      });

      return { ...principal(user, 'device', grantId, 'enrollment'), grantId };
    });

    this.notifyChange(id);

    return result;
  }

  private notifyChange(id: string): void {
    // A delivery failure cannot change the outcome of an already committed approval.
    void this.realtime?.notifyDeviceApproval(id).catch(() => undefined);
  }
}
