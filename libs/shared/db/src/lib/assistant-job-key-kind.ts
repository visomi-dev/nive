export const assistantJobKeyKind = 'assistant-job-key';

/** Exclude this kind from every path that opens units as application data. */
export function isAssistantJobKeyRecord(context: { kind: string }): boolean {
  return context.kind === assistantJobKeyKind;
}
