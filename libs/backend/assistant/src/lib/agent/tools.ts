import { z } from 'zod';

import { isJobId } from '../policy';

import type { Correction, ModelToolCall } from './model';

export type DocumentContent = {
  readonly mediaType: string;
  readonly bytes: Uint8Array;
};

export type AssistantTool<Input = never> = {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodType;
  readonly run: (input: Input, context: { readonly signal: AbortSignal }) => Promise<unknown>;
};

export function registerTools(tools: readonly AssistantTool[]) {
  const registered = new Map(tools.map((tool) => [tool.name, tool]));

  if (registered.size !== tools.length) {
    throw new Error('assistant_duplicate_tool');
  }

  const definitions = tools.map(({ name, description, input }) => ({
    name,
    description,
    inputSchema: z.toJSONSchema(input, { io: 'input' }),
  }));

  return { registered, definitions };
}

export async function prepareTools(
  calls: readonly ModelToolCall[],
  registered: ReadonlyMap<string, AssistantTool>,
): Promise<
  | Extract<Correction, 'unknown_tool' | 'invalid_tool_input'>
  | {
      tool: string;
      input: unknown;
      run: (signal: AbortSignal) => Promise<unknown>;
    }[]
> {
  if (calls.length === 0) {
    return 'invalid_tool_input';
  }

  const prepared = [];

  for (const call of calls) {
    const tool = registered.get(call.name);

    if (!tool) {
      return 'unknown_tool';
    }

    const input = await tool.input.safeParseAsync(call.input);

    if (!input.success) {
      return 'invalid_tool_input';
    }

    // The registry erases each tool's input type. This value came from that tool's schema.
    prepared.push({
      tool: tool.name,
      input: call.input,
      run: (signal: AbortSignal) => tool.run(input.data as never, { signal }),
    });
  }

  return prepared;
}

export function untrustedEnvelope(data: unknown, jobId: string): string {
  const serialized = JSON.stringify(data) ?? 'null';

  return JSON.stringify({
    untrusted: { provenance: 'possibly-imported-file', paths: ['/data'] },
    data: isJobId(jobId) ? serialized.replace(new RegExp(jobId, 'gi'), '[redacted]') : serialized,
  });
}
