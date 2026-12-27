import { appendFileSync } from 'node:fs';

import { createTransport, type SendMailOptions } from 'nodemailer';

const mailbox = process.env['TEST_MAILBOX_PATH'];

if (process.env['NODE_ENV'] !== 'test' || !mailbox) {
  throw new Error('isolated_mail_fixture_required');
}

const transport = createTransport({ streamTransport: true, buffer: true });
const sendMail = transport.sendMail.bind(transport);
const mailer = Object.getPrototypeOf(transport) as { sendMail: typeof transport.sendMail };

// Exercise the same MIME serialization without opening a host SMTP listener.
mailer.sendMail = async (message: SendMailOptions) => {
  const sent = await sendMail(message);
  const entry = { to: sent.envelope.to[0], raw: sent.message.toString('utf8') };

  appendFileSync(mailbox, `${JSON.stringify(entry)}\n`, { mode: 0o600 });

  return sent;
};
