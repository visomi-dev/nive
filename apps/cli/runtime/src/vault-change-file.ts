import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { dataEnvelopeSchema, maxVaultPlaintextBytes, type DataEnvelope } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { maxIpcMessageBytes } from './ipc-transport';
import { isPrivateFile } from './private-path';
import { replacePrivateFile } from './private-replace';

export const maxSavedChanges = 16;
// The existing data envelope reserves four bytes for the plaintext length.
export const changeChunkBytes = maxVaultPlaintextBytes - 4;
const maxParts = Math.ceil(maxIpcMessageBytes / changeChunkBytes) + 2;
const maxLineBytes = Math.ceil((changeChunkBytes * 4) / 3) + 4096;
const manifest = z
  .strictObject({
    version: z.literal(1),
    rows: z.array(z.strictObject({ id: z.uuid(), parts: z.int().min(1).max(maxParts) })).max(maxSavedChanges),
  })
  .refine(({ rows }) => new Set(rows.map(({ id }) => id)).size === rows.length);

export type SavedChange = { id: string; header: DataEnvelope; parts: DataEnvelope[] };

async function* readLines(input: AsyncIterable<Buffer>) {
  let rest = Buffer.alloc(0);

  for await (const chunk of input) {
    let start = 0;
    let end = chunk.indexOf(10);

    while (end !== -1) {
      const line = chunk.subarray(start, end);

      if (rest.length + line.length > maxLineBytes) {
        throw new Error('changes_unreadable');
      }

      yield Buffer.concat([rest, line]).toString('utf8');
      rest = Buffer.alloc(0);
      start = end + 1;
      end = chunk.indexOf(10, start);
    }

    const tail = chunk.subarray(start);

    if (rest.length + tail.length > maxLineBytes) {
      throw new Error('changes_unreadable');
    }

    rest = Buffer.concat([rest, tail]);
  }

  if (rest.length) {
    throw new Error('changes_unreadable');
  }
}

async function readChanges(lines: ReturnType<typeof readLines>) {
  const parse = async <T>(schema: z.ZodType<T>) => {
    const line = await lines.next();

    if (line.done) {
      throw new Error('changes_unreadable');
    }

    return schema.parse(JSON.parse(line.value));
  };

  try {
    const { rows } = await parse(manifest);
    const changes: SavedChange[] = [];

    for (const { id, parts: count } of rows) {
      const header = await parse(dataEnvelopeSchema);
      const parts: DataEnvelope[] = [];

      for (let index = 0; index < count; index++) {
        const part = await parse(dataEnvelopeSchema);

        parts.push(part);
      }

      changes.push({ id, header, parts });
    }

    const end = await lines.next();

    if (!end.done) {
      throw new Error('changes_unreadable');
    }

    return changes;
  } finally {
    await lines.return(undefined);
  }
}

export class VaultChangeFile {
  constructor(private readonly path: string) {}

  async read(): Promise<SavedChange[]> {
    const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw new Error('changes_unreadable');
        }

        return undefined;
      },
    );

    if (!file) {
      return [];
    }

    try {
      const info = await file.stat();

      const privateAccess = await isPrivateFile(this.path, info);

      if (!privateAccess || info.size > maxLineBytes * (maxSavedChanges * (maxParts + 1) + 1)) {
        throw new Error('changes_unreadable');
      }

      const changes = await readChanges(readLines(file.createReadStream({ autoClose: false })));

      return changes;
    } catch {
      throw new Error('changes_unreadable');
    } finally {
      await file.close();
    }
  }

  write(rows: SavedChange[]) {
    function* lines() {
      const index = manifest.parse({ version: 1, rows: rows.map(({ id, parts }) => ({ id, parts: parts.length })) });

      yield `${JSON.stringify(index)}\n`;

      for (const { header, parts } of rows) {
        yield `${JSON.stringify(header)}\n`;

        for (const part of parts) {
          yield `${JSON.stringify(part)}\n`;
        }
      }
    }

    return replacePrivateFile(this.path, lines());
  }
}
