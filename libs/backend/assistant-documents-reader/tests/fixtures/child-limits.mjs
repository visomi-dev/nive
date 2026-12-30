import { createServer } from 'node:net';

const chunks = [];

for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const mode = Buffer.concat(chunks).toString();

switch (mode) {
  case 'memory': {
    const retained = Array.from({ length: 16 }, () => Buffer.alloc(32 * 1024 * 1024, 1));

    process.stdout.write(JSON.stringify({ status: retained.length === 16 ? 'password' : 'damaged' }));
    break;
  }
  case 'time':
    await new Promise((resolve) => setTimeout(resolve, 20_000));

    break;
  case 'output':
    process.stdout.write(Buffer.alloc(25 * 1024 * 1024, 65));
    break;
  case 'isolation': {
    const server = createServer();
    const denied = await new Promise((resolve) => {
      server.once('error', (error) => resolve(error.code === 'EPERM'));
      server.listen(0, '127.0.0.1', () => server.close(() => resolve(false)));
    });

    process.stdout.write(
      JSON.stringify({ status: denied && Object.keys(process.env).length === 0 ? 'password' : 'damaged' }),
    );
    break;
  }
  case 'invalid-json':
    process.stdout.write('not json');
    break;
  default:
    process.stdout.write('{"status":"unknown"}');
}
