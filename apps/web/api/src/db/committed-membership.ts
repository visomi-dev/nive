import type { MembershipHead, MembershipMember, MembershipRecord } from '@visomi-stack/shared-db';

/** Replay the projection of the records already verified and committed by appendMembership. */
export function committedMembership(log: readonly { record: MembershipRecord }[]): MembershipHead | undefined {
  const first = log[0]?.record;

  if (first?.payload.change.kind !== 'bootstrap') {
    return;
  }

  const members = new Map<string, MembershipMember>();
  const previouslyEnrolled = new Set<string>();
  const add = ({ challenge, memberKind }: MembershipMember) => {
    previouslyEnrolled.add(challenge.deviceId);
    members.set(challenge.deviceId, { challenge, memberKind });
  };
  let rotating = false;

  for (const {
    record: {
      payload: { change },
    },
  } of log) {
    switch (change.kind) {
      case 'bootstrap':
      case 'approve': {
        const { proof: _proof, ...challenge } = change.proof;

        add({ challenge, memberKind: change.memberKind });
        break;
      }
      case 'revoke':
        change.deviceIds.forEach((id) => members.delete(id));
        rotating = true;
        break;
      case 'rotate':
        rotating = false;
        break;
    }
  }

  const last = log.at(-1)!.record;
  const { ownerId, key, epoch } = last.payload;

  return { ownerId, key, pin: { epoch, checkpoint: last.next }, members, previouslyEnrolled, rotating };
}
