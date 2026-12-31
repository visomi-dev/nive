import { Socket } from 'node:net';

const channel = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true });
const mode = process.argv[3];
const ready = '{"kind":"outcome","outcome":{"state":"ready"}}\n';
const record = '{"kind":"recordStep","seq":1,"step":1}\n';
let receivedStart = false;
let start = '';

channel.on('data', (chunk: Buffer) => {
  if (receivedStart) {
    if (mode === 'replay') {
      channel.end(record);
    }

    return;
  }

  start += chunk.toString();

  if (!start.endsWith('\n')) {
    return;
  }

  receivedStart = true;
  handleStart(start);
});

function handleStart(message: string) {
  switch (mode) {
    case 'crash':
      return process.exit(1);
    case 'change':
      if (message !== `${process.argv[4]}\n`) {
        process.exit(1);
      }

      channel.end('{"kind":"outcome","outcome":{"state":"change_off_topic"}}\n');
      break;
    case 'environment':
      if (Object.keys(process.env).length > 0) {
        process.exit(1);
      }

      channel.end(ready);
      break;
    case 'bad':
      channel.end('{"kind":"recordStep","seq":1,"step":1,"id":"foreign-job"}\n');
      break;
    case 'large':
      channel.end(' '.repeat(2048) + ready);
      break;
    case 'duplicate-key':
      channel.end('{"kind":"outcome","kind":"outcome","outcome":{"state":"ready"}}\n');
      break;
    case 'late':
      channel.write(ready);
      setTimeout(() => channel.end(record), 10);
      break;
    case 'duplicate':
      channel.end(ready + ready);
      break;
    case 'abort':
    case 'replay':
      channel.write(record);
      break;
    case 'oom': {
      const blocks: number[][] = [];

      for (;;) {
        blocks.push(Array<number>(128 * 1024).fill(7));
      }
    }
  }
}
