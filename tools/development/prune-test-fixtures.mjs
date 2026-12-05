import { sweepTestFixtures } from '../../libs/development/testing/src/lib/cleanup';

async function main() {
  const args = process.argv.slice(2);

  if (args.some((arg) => arg !== '--force')) {
    process.stderr.write('Usage: pnpm test:prune [--force]\n');
    process.exitCode = 1;

    return;
  }

  let removed = 0;
  const complete = await sweepTestFixtures({
    manual: true,
    force: args.includes('--force'),
    report: (message) => {
      removed++;
      process.stdout.write(`${message}\n`);
    },
  });

  process.stdout.write(`Removed ${removed} test resources.\n`);
  process.exitCode = complete ? 0 : 1;
}

void main().catch(() => {
  process.stderr.write('isolated_fixture_sweep_incomplete\n');
  process.exitCode = 1;
});
