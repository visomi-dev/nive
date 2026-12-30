import type { TemporaryFailure } from '../policy';

export type ModelUsage = {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
};

export type ModelToolCall = { readonly name: string; readonly input: unknown };

export type Correction = 'unknown_tool' | 'invalid_tool_input' | 'invalid_proposal';

type JobMessage =
  | { readonly kind: 'tool_result'; readonly tool: string; readonly envelope: string }
  | { readonly kind: 'correction'; readonly code: Correction };

export type ModelRequest = {
  readonly instructions: { readonly cache: 'shared'; readonly text: string };
  readonly conversation: { readonly cache: 'never'; readonly messages: readonly JobMessage[] };
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: JsonSchema }[];
  readonly resultSchema: JsonSchema;
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
};

type JsonSchema = Readonly<Record<string, unknown>>;

export type ModelResponse =
  | ({ readonly usage: ModelUsage } & (
      | { readonly stopReason: 'tool_calls'; readonly calls: readonly ModelToolCall[] }
      | { readonly stopReason: 'complete'; readonly result: unknown }
      | { readonly stopReason: 'output_limit' }
    ))
  | { readonly stopReason: TemporaryFailure | 'aborted'; readonly usage: ModelUsage | null };

export type AssistantModel = { call: (request: ModelRequest) => Promise<ModelResponse> };
