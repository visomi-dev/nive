import { merchantReply, type MerchantCommand } from './merchant-protocol';
import type { OnNotice } from './vault-review';
import { callVault, type ReportBatch } from './vault-socket';

export async function callMerchant(
  directory: string,
  { command, scopeId, household }: { command: MerchantCommand; scopeId?: string; household?: boolean },
  signal: AbortSignal,
  onNotice: OnNotice,
  reportBatch?: ReportBatch,
) {
  const result =
    scopeId || household
      ? callVault(directory, { kind: 'household', scopeId, command }, signal, onNotice, reportBatch)
      : callVault(directory, command, signal, onNotice, reportBatch);
  const reply = await result;

  return merchantReply.parse(reply.status === 'declined' ? { status: 'merchant_declined' } : reply);
}
