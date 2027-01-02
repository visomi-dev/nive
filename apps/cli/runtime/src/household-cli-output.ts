import { formatMoney, safeTerminalText } from '@nive/finance';
import type { z } from 'zod';

import { formatItemHistory } from './finance-cli-views';
import { householdCapacityMessage } from './household-capacity-copy';
import type { householdReadData, householdReply } from './household-protocol';
import { formatItemCategory } from './shopping-cli';
import { formatShoppingComparison } from './shopping-comparison-copy';
import { formatSpendingReport } from './spending-report';
import type { HouseholdCommand } from './vault-socket';

function formatResult(
  result: z.infer<typeof householdReply> | { status: string },
  command?: HouseholdCommand['command'],
) {
  if (!('data' in result)) {
    if (result.status === 'applied' && command?.kind === 'household-profile') {
      return command.profile.kind === 'create'
        ? 'Household profile created.'
        : 'Your name in the Household was updated.';
    }

    return result.status === 'declined' ? 'Plan declined.' : result.status;
  }

  const { data } = result;

  if ('message' in data) {
    return [
      data.message,
      data.id,
      data.link,
      ...(data.invites ?? []).map(({ id, name, expiresAt, requested }) =>
        [id, name && safeTerminalText(name), `Expires ${expiresAt}`, requested && 'Asked to join']
          .filter(Boolean)
          .join(' · '),
      ),
    ]
      .filter(Boolean)
      .join('\n');
  }

  if ('added' in data) {
    return `Added ${data.added} · Skipped ${data.skipped}`;
  }

  if ('entryIds' in data) {
    return ['Applied.', ...data.entryIds].join('\n');
  }

  return formatRead(data);
}

function formatRead(data: z.infer<typeof householdReadData>) {
  if ('spending' in data) {
    return formatSpendingReport(data);
  }

  if ('shoppingComparison' in data) {
    return formatShoppingComparison(data.shoppingComparison);
  }

  if ('members' in data) {
    return data.members
      .map(({ id, name, role, self }) =>
        [id, name, role ?? 'Role unavailable', self && 'You'].filter(Boolean).join(' · '),
      )
      .join('\n');
  }

  const money = (amount: string) => `${data.currency} ${formatMoney(amount, data.currency)}`;

  if ('months' in data) {
    return (
      data.months
        .map(
          ({ month, spentMinor, contributedMinor }) =>
            `${month} · Spent ${money(spentMinor)} · Contributed ${money(contributedMinor)}`,
        )
        .join('\n') || 'No months with activity.'
    );
  }

  if ('itemHistory' in data) {
    return formatItemHistory(data.itemHistory, data.currency);
  }

  if ('current' in data) {
    return [data.current, data.next]
      .map(({ period, totalMinor, withoutAmount, items }) => {
        const total = money(totalMinor);
        const summary = withoutAmount ? `${total} known · ${withoutAmount} without an amount` : total;

        return [
          `${period.start} – ${period.end} · ${summary}`,
          ...items.map(({ id, kind, date, name, amountMinor }) =>
            [id, date, kind, safeTerminalText(name), amountMinor === undefined ? 'No amount' : money(amountMinor)].join(
              ' · ',
            ),
          ),
        ].join('\n');
      })
      .join('\n\n');
  }

  if ('period' in data) {
    return [
      `${data.period.start} – ${data.period.end}`,
      `Estimate ${money(data.estimateMinor)} · Left ${money(data.leftMinor)}`,
      ...data.groups.map(
        ({ group, estimateMinor }) => `${safeTerminalText(group ?? 'No group')} · ${money(estimateMinor)}`,
      ),
      ...data.purchases.flatMap((purchase) => [
        [
          purchase.id,
          purchase.date,
          safeTerminalText(purchase.name),
          purchase.group && safeTerminalText(purchase.group),
          purchase.estimateMinor === undefined ? 'No estimate' : money(purchase.estimateMinor),
          purchase.actualMinor && `Recorded ${money(purchase.actualMinor)}`,
          purchase.archived && 'Archived',
        ]
          .filter(Boolean)
          .join(' · '),
        ...purchase.items.map((item) =>
          [
            item.done ? '  [x]' : '  [ ]',
            item.quantity,
            item.unit && safeTerminalText(item.unit),
            safeTerminalText(item.name),
            item.unitPriceMinor === undefined ? 'No price' : money(item.unitPriceMinor),
            formatItemCategory(item),
          ]
            .filter(Boolean)
            .join(' '),
        ),
      ]),
    ].join('\n');
  }

  if ('accounts' in data) {
    return (
      data.accounts
        .map(({ id, name, balanceMinor, archived }) =>
          [id, safeTerminalText(name), money(balanceMinor), archived && 'Archived'].filter(Boolean).join(' · '),
        )
        .join('\n') || 'No Household accounts.'
    );
  }

  if ('recurring' in data) {
    return (
      data.recurring
        .map((item) =>
          [
            item.id,
            safeTerminalText(item.description),
            money(item.amountMinor),
            item.accountId ?? item.payerId,
            item.date ?? `Day ${item.dayOfMonth}`,
            item.active ? 'Active' : 'Paused',
          ].join(' · '),
        )
        .join('\n') || 'No recurring expenses.'
    );
  }

  return [
    data.month,
    `Spent ${money(data.totals.spentMinor)} · Contributed ${money(data.totals.contributedMinor)}`,
    ...data.totals.members.map(({ id, name, active, paidMinor, contributedMinor }) =>
      [
        id,
        safeTerminalText(name),
        active ? 'Active' : 'Former',
        `Paid ${money(paidMinor)}`,
        `Contributed ${money(contributedMinor)}`,
      ].join(' · '),
    ),
    ...(data.totals.accounts ?? []).map(({ id, name, paidMinor }) =>
      [id, safeTerminalText(name), `Paid ${money(paidMinor)}`].join(' · '),
    ),
    ...data.expenses.map(({ id, date, amountMinor, payerId, description, group, account, accountId, voided }) =>
      [
        id,
        date,
        'Expense',
        money(amountMinor),
        accountId ?? payerId,
        safeTerminalText(description),
        group && safeTerminalText(group),
        account && `Account: ${safeTerminalText(account)}`,
        voided && 'Void',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...data.contributions.map(({ id, date, amountMinor, memberId, note, accountId, voided }) =>
      [
        id,
        date,
        'Contribution',
        money(amountMinor),
        memberId,
        accountId,
        note && safeTerminalText(note),
        voided && 'Void',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...(data.transfers ?? []).map(({ id, date, amountMinor, fromAccountId, toAccountId, note, voided }) =>
      [
        id,
        date,
        'Transfer',
        money(amountMinor),
        `${fromAccountId} → ${toAccountId}`,
        note && safeTerminalText(note),
        voided && 'Void',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  ].join('\n');
}

export function writeHouseholdResult(
  result: z.infer<typeof householdReply> | { status: string },
  json: boolean,
  command?: HouseholdCommand['command'],
): void {
  if ('data' in result && 'capacity' in result.data) {
    for (const capacity of result.data.capacity ?? []) {
      process.stderr.write(`${householdCapacityMessage(capacity)}\n`);
    }
  }

  process.stdout.write(`${json ? JSON.stringify(result) : formatResult(result, command)}\n`);
}
