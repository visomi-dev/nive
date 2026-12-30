import { createECDH } from 'node:crypto';

export type WebPushConfig = { publicKey: string; privateKey: string; subject: string };

export function webPushConfig(env: NodeJS.ProcessEnv, siteOrigin?: string): WebPushConfig | undefined {
  const { WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey } = env;

  if (!publicKey && !privateKey) {
    return undefined;
  }

  try {
    if (
      !publicKey ||
      !privateKey ||
      !/^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/.test(publicKey) ||
      !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(privateKey)
    ) {
      throw new Error();
    }

    const key = createECDH('prime256v1');

    key.setPrivateKey(Buffer.from(privateKey, 'base64url'));

    if (key.getPublicKey().toString('base64url') !== publicKey) {
      throw new Error();
    }
  } catch {
    throw new Error('web_push_configuration_invalid');
  }

  const origin = siteOrigin ? URL.parse(siteOrigin) : null;
  const subject = origin?.protocol === 'https:' ? origin.origin : 'https://gonive.com';

  return { publicKey, privateKey, subject };
}
