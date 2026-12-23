import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, open, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { validCredential } from './account-client';
import { isPrivateFile, openNewPrivateFile, requirePrivateDirectory } from './private-path';

const credentialSchema = z.strictObject({
  credential: z.string(),
  accountId: z.uuid(),
  origin: z.string(),
  createdAt: z.iso.datetime(),
});

type Credential = z.infer<typeof credentialSchema>;
type StoredCredential = { credential: Credential; info: Stats };

export class AccountCredentials {
  private constructor(
    private readonly directory: string,
    private readonly path = join(directory, 'account-session.json'),
  ) {}

  static async open(directory: string, signal?: AbortSignal): Promise<AccountCredentials> {
    await requirePrivateDirectory(directory, signal);

    return new AccountCredentials(directory);
  }

  async read(): Promise<StoredCredential | undefined> {
    const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return undefined;
        }

        throw new Error('private_credential_required');
      },
    );

    if (!file) {
      return undefined;
    }

    try {
      const info = await file.stat();

      const privateFile = await isPrivateFile(this.path, info);

      if (!privateFile || info.size > 4096) {
        throw new Error('private_credential_required');
      }

      const contents = await file.readFile('utf8');
      const credential = credentialSchema.parse(JSON.parse(contents));

      if (!validCredential(credential.origin, credential.credential)) {
        throw new Error('invalid_credential');
      }

      return { credential, info };
    } finally {
      await file.close();
    }
  }

  async save(credential: Credential): Promise<void> {
    const temporary = join(this.directory, `.${randomUUID()}.session`);
    const file = await openNewPrivateFile(temporary);

    try {
      await file.writeFile(JSON.stringify(credential)).finally(() => file.close());

      // Publish the complete file without replacing another CLI's session.
      await link(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async remove(stored: StoredCredential): Promise<void> {
    const info = await lstat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }

      throw error;
    });

    if (info?.ino === stored.info.ino && info.dev === stored.info.dev) {
      await rm(this.path, { force: true });
    }
  }
}
