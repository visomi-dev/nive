import type { Readable, Writable } from 'node:stream';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import {
  CancelledNotificationSchema,
  isJSONRPCRequest,
  type JSONRPCMessage,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';

export class NoticeTransport extends StdioServerTransport {
  private readonly calls = new Map<RequestId, (() => Promise<void>)[]>();
  private readonly replies = new Map<RequestId, (() => Promise<void>)[]>();

  private acknowledging = Promise.resolve();

  constructor(
    stdin: Readable = process.stdin,
    private readonly stdout: Writable = process.stdout,
  ) {
    super(stdin, stdout);
  }

  override async start() {
    const receive = this.onmessage;

    this.onmessage = (message) => {
      if (isJSONRPCRequest(message) && message.method === 'tools/call') {
        const replies = [...this.replies.values()].flat();

        this.replies.clear();
        this.acknowledging = this.acknowledging.then(async () => {
          await Promise.allSettled(replies.map((acknowledge) => acknowledge()));
        });

        this.calls.set(message.id, []);
      } else if ('method' in message && message.method === 'notifications/cancelled') {
        const cancellation = CancelledNotificationSchema.safeParse(message);

        const requestId = cancellation.data?.params.requestId;

        if (requestId !== undefined) {
          // Observe the notification on the wire, including request ID 0.
          this.calls.delete(requestId);
          this.replies.delete(requestId);
        }
      }

      receive?.(message);
    };

    await super.start();
  }

  waitForAcknowledgments() {
    return this.acknowledging;
  }

  trackReply(id: RequestId, acknowledgments: (() => Promise<void>)[]) {
    this.calls.get(id)?.push(...acknowledgments);
  }

  override async send(message: JSONRPCMessage) {
    if (!('result' in message || 'error' in message) || message.id === undefined) {
      await this.write(message);

      return;
    }

    const { id } = message;
    const acknowledgments = this.calls.get(id);

    try {
      await this.write(message);

      // Only a later tool call can acknowledge this completed reply.
      if ('result' in message && acknowledgments?.length && this.calls.get(id) === acknowledgments) {
        this.replies.set(id, acknowledgments);
      }
    } finally {
      if (this.calls.get(id) === acknowledgments) {
        this.calls.delete(id);
      }
    }
  }

  private write(message: JSONRPCMessage): Promise<void> {
    // The SDK send promise can resolve while stdout still has a pending write.
    return new Promise((resolve, reject) => {
      this.stdout.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }
}
