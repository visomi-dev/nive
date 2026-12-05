import { assertPortAvailable, resolvePorts } from '../../libs/development/testing/src/lib/ports.cjs';

try {
  const [command, ...names] = process.argv.slice(2);
  const resolved = resolvePorts();

  if (command === '--check' && names.length && names.every((name) => Object.hasOwn(resolved.ports, name))) {
    for (const name of names) {
      await assertPortAvailable(resolved.ports[name]);
    }
    console.log('Ports available.');
  } else if (command === undefined) {
    console.log(JSON.stringify(resolved, null, 2));
  } else if (!names.length && Object.hasOwn(resolved.ports, command)) {
    console.log(resolved.ports[command]);
  } else {
    throw new Error('Usage: pnpm ports [service | --check service ...]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
