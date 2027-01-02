import { createHash } from 'node:crypto';

import { canonicalFinanceInput, safeTerminalText } from '@nive/finance';
import {
  HouseholdCapacityError,
  HouseholdReadOnly,
  HouseholdStorageLimit,
  requireWritableHousehold,
} from '@nive/household';
import {
  runtimeHouseholdInvitesBody,
  runtimeHouseholdInvitesPath,
  runtimeHouseholdInvitesResponseSchema,
  runtimeHouseholdInvitesVersion,
  type RuntimeHouseholdInviteCommand,
  type RuntimePendingInvite,
} from '@nive/household/access';
import type { MembershipHead } from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { ZodError } from 'zod';

import type { HouseholdInviteCommand, HouseholdInviteReply } from './household-invite-protocol';
import { readHouseholdIdentity } from './household-ledger';
import { vaultPath, VaultHttpError, workspaceTarget } from './vault-http';
import type { VaultLedgerSession } from './vault-ledger-session';
import { PendingWriteQuotaError } from './vault-outbox';
import type { Approve } from './vault-protocol';

type Response = ReturnType<typeof runtimeHouseholdInvitesResponseSchema.parse>;

const invitationErrors = new Map([
  ['scope_access_denied', 'household_invite_admin_required'],
  ['household_invite_unavailable', 'household_invite_unavailable'],
  ['household_invite_quota', 'household_invite_quota'],
  ['household_history_unshareable', 'household_history_unshareable'],
  ['household_history_limit', 'household_history_limit'],
  ['plan_changed', 'plan_changed'],
  ['device_state_conflict', 'plan_changed'],
  ['email_invalid', 'email_invalid'],
]);

export async function requestHouseholdInvites<T extends RuntimeHouseholdInviteCommand>(
  { api, custody, signal }: Pick<VaultLedgerSession, 'api' | 'custody' | 'signal'>,
  head: MembershipHead,
  command: T,
): Promise<Extract<Response, { action: T['action'] }>> {
  const version = runtimeHouseholdInvitesVersion;
  const authorization = await signSyncRequest(
    { crypto, binding: { ...custody.binding, key: head.key }, custody: custody.device },
    head.pin.epoch,
    runtimeHouseholdInvitesBody(version, command, api.csrf),
    () => signal.throwIfAborted(),
  );
  const path = `${vaultPath(head.key)}${runtimeHouseholdInvitesPath}`;
  const raw = await api.request(path, signal, { version, command, authorization }).catch((error: unknown) => {
    if (error instanceof VaultHttpError) {
      const code = error.code && invitationErrors.get(error.code);

      if (code) {
        throw new Error(code);
      }

      if (error.status === 404 && (!error.code || error.code === 'not_found')) {
        throw new Error('household_invites_server_upgrade');
      }

      if (error.status < 500) {
        throw error;
      }
    }

    if (command.action !== 'list') {
      throw new Error('household_invite_change_unknown');
    }

    throw error;
  });
  const reply = runtimeHouseholdInvitesResponseSchema.safeParse(raw);

  if (!reply.success || reply.data.action !== command.action) {
    throw new Error(command.action === 'list' ? 'household_invites_server_upgrade' : 'household_invite_change_unknown');
  }

  return reply.data as Extract<Response, { action: T['action'] }>;
}

async function loadInvitationContext(session: VaultLedgerSession, writing: boolean) {
  const { api, signal } = session;
  const {
    membership: { head },
    replica,
  } = await session.load();
  const identity = await readHouseholdIdentity(api, head, signal);

  if (identity.role === 'member') {
    throw new Error('household_invite_admin_required');
  }

  if (writing) {
    await replica.requireNoPendingWrite();
  }

  const saved = await replica.readHousehold();

  if (!saved) {
    throw new Error('household_ledger_missing');
  }

  if (writing) {
    await replica.requireNoPendingWrite();

    requireWritableHousehold(saved.value, saved.blocksEnabled);
  }

  const target = workspaceTarget(head.key);
  const version = { ...target, identity, generation: head.key.generation, pin: head.pin, revision: saved.revision };

  return {
    version,
    target,
    saved,
    list: async () => {
      const response = await requestHouseholdInvites(session, head, { action: 'list' });

      return response.invites;
    },
    cancel: (id: string, expected?: Omit<RuntimePendingInvite, 'id'>) =>
      requestHouseholdInvites(session, head, { action: 'cancel', id, expected }),
    create: (email: string) => requestHouseholdInvites(session, head, { action: 'create', email }),
    saveLabel: (id: string, name: string) =>
      replica.writeObject(
        head,
        {
          ...saved.value,
          version: saved.value.version === 3 ? 3 : 2,
          inviteLabels: { ...saved.value.inviteLabels, [id]: { name } },
        },
        saved.revision,
      ),
    requireNoPendingWrite: () => replica.requireNoPendingWrite(),
  };
}

type InviteContext = Awaited<ReturnType<typeof loadInvitationContext>>;
type ReviewedCommand = Exclude<HouseholdInviteCommand, { action: 'list' }>;

async function invitationReview(current: InviteContext, command: ReviewedCommand) {
  const label = current.saved.value.name;
  const household = label ? [`Household name: ${safeTerminalText(label)}`] : [];

  if (command.action === 'create') {
    const email = command.email.toLowerCase();
    const lines = [
      'Create a Household invitation?',
      ...household,
      `Email: ${safeTerminalText(email)}`,
      `Name: ${safeTerminalText(command.name)}`,
      `The link opens in ${command.language === 'es' ? 'Spanish' : 'English'}.`,
      'The link lets this email ask to join. A Household admin must still approve them in the Nive app.',
      'The link is shown only once.',
    ];

    return { lines, email };
  }

  const invites = await current.list();
  const invite = invites.find(({ id }) => id === command.id);

  if (!invite) {
    throw new Error('household_invite_unavailable');
  }

  const name = current.saved.value.inviteLabels?.[invite.id]?.name;
  const lines = [
    'Cancel this Household invitation?',
    'Cancelling closes this link and any request to join.',
    ...household,
    `Invitation: ${invite.id}`,
    `Name: ${name ? safeTerminalText(name) : 'No saved name'}`,
    `Expires: ${invite.expiresAt}`,
    invite.requested ? 'Someone already asked to join.' : 'No one has asked to join.',
  ];

  return { lines, invite };
}

function reviewDigest(
  context: InviteContext,
  command: ReviewedCommand,
  review: Awaited<ReturnType<typeof invitationReview>>,
) {
  return createHash('sha256')
    .update(canonicalFinanceInput({ ...context.version, command, review }))
    .digest('hex');
}

export async function runHouseholdInvites(
  command: HouseholdInviteCommand,
  session: VaultLedgerSession,
  approve?: Approve,
): Promise<HouseholdInviteReply | { status: 'declined' }> {
  const { api, signal } = session;
  const writing = command.action === 'create';
  const current = await loadInvitationContext(session, writing);

  if (command.action === 'list') {
    const pending = await current.list();
    const invites = pending.map((invite) => ({
      ...invite,
      name: current.saved.value.inviteLabels?.[invite.id]?.name ?? null,
    }));

    return {
      status: 'invitations',
      data: { invites, message: invites.length ? 'Pending invitations' : 'No pending invitations.' },
    };
  }

  const review = await invitationReview(current, command);
  const digest = reviewDigest(current, command, review);
  const { scopeId } = current.target;
  const approved = await approve?.(digest, signal, { scopeId, revision: current.saved.revision, lines: review.lines });

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' };
  }

  if (approved !== digest) {
    throw new Error('plan_changed');
  }

  const fresh = await loadInvitationContext(session, writing).catch((error: unknown) => {
    if (
      error instanceof Error &&
      ['household_invite_admin_required', 'household_ledger_missing'].includes(error.message)
    ) {
      throw new Error('plan_changed');
    }

    throw error;
  });
  const reviewed = await invitationReview(fresh, command);

  if (reviewDigest(fresh, command, reviewed) !== digest) {
    throw new Error('plan_changed');
  }

  signal.throwIfAborted();

  if (reviewed.email !== undefined && command.action === 'create') {
    return createInvitation(fresh, api.origin, { ...command, email: reviewed.email });
  }

  if (!reviewed.invite) {
    throw new Error('plan_changed');
  }

  const { id, expiresAt, requested } = reviewed.invite;

  await fresh.cancel(id, { expiresAt, requested });

  return { status: 'invitation-cancelled', data: { id, message: 'Invitation cancelled.' } };
}

async function createInvitation(
  context: InviteContext,
  origin: string,
  { email, name, language }: Extract<ReviewedCommand, { action: 'create' }>,
): Promise<HouseholdInviteReply> {
  const { id, secret } = await context.create(email);

  try {
    await context.saveLabel(id, name);
  } catch (error) {
    const rejected = labelWriteRejected(error);
    const cancelled = await (rejected && cancelRejectedInvite(context, id));

    if (cancelled) {
      return {
        status: 'invitation-label-rejected',
        data: { id, message: 'We couldn’t save the invitation name, so we cancelled the invitation.' },
      };
    }

    const message = rejected
      ? 'We couldn’t save the invitation name or confirm cancellation.'
      : 'We created the invitation and couldn’t confirm that its name synced.';

    return {
      status: 'invitation-uncertain',
      data: {
        id,
        message: `${message} Check pending invitations in the Nive app before trying again.`,
      },
    };
  }

  const link = new URL(`/app/${language}/household/invite`, origin);

  link.hash = new URLSearchParams({
    tenantId: context.target.tenantId,
    scopeId: context.target.scopeId,
    id,
    secret,
  }).toString();

  return {
    status: 'invitation-created',
    data: { id, link: link.href, message: 'The link is shown only once. Share it with the invited person.' },
  };
}

function labelWriteRejected(error: unknown) {
  return (
    error instanceof HouseholdCapacityError ||
    error instanceof HouseholdStorageLimit ||
    error instanceof HouseholdReadOnly ||
    error instanceof PendingWriteQuotaError ||
    error instanceof ZodError ||
    (error instanceof Error && ['sync_batch_discarded', 'sync_conflict'].includes(error.message))
  );
}

async function cancelRejectedInvite(context: InviteContext, id: string) {
  try {
    await context.requireNoPendingWrite();

    await context.cancel(id);

    return true;
  } catch (error) {
    return error instanceof Error && error.message === 'household_invite_unavailable';
  }
}
