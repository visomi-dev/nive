import { parseMoney, type Currency } from '@nive/finance';

type Check = 'matches' | 'mismatches' | 'not_available';

type StatementAmounts = {
  currency: Currency;
  movements: readonly string[];
  credits?: string;
  debits?: string;
  opening?: string;
  closing?: string;
};

export type StatementReconciliation = {
  status: Check;
  credits: Check;
  debits: Check;
  balance: Check;
};

function minor(value: string | undefined, currency: Currency) {
  if (value === undefined) {
    return undefined;
  }

  try {
    return BigInt(parseMoney(value, currency));
  } catch {
    return undefined;
  }
}

function compare(actual: bigint, expected: bigint | undefined): Check {
  if (expected === undefined) {
    return 'not_available';
  }

  return actual === expected ? 'matches' : 'mismatches';
}

export function reconcileStatement(statement: StatementAmounts): StatementReconciliation {
  const { currency, movements } = statement;
  const absent: StatementReconciliation = {
    status: 'not_available',
    credits: 'not_available',
    debits: 'not_available',
    balance: 'not_available',
  };
  let inflow = BigInt(0);
  let outflow = BigInt(0);

  for (const movement of movements) {
    const amount = minor(movement, currency);

    if (amount === undefined) {
      return absent;
    }

    if (amount < 0) {
      outflow -= amount;
    } else {
      inflow += amount;
    }
  }

  const opening = minor(statement.opening, currency);
  const closing = minor(statement.closing, currency);
  const credits = compare(inflow, minor(statement.credits, currency));
  const debits = compare(outflow, minor(statement.debits, currency));
  const balance = opening === undefined ? 'not_available' : compare(opening + inflow - outflow, closing);
  const checks = [credits, debits, balance];
  const available = checks.includes('matches') ? 'matches' : 'not_available';
  const status = checks.includes('mismatches') ? 'mismatches' : available;

  return { status, credits, debits, balance };
}
