const { createHash } = require('node:crypto');
const { realpathSync } = require('node:fs');
const { createServer } = require('node:net');
const { resolve: resolvePath } = require('node:path');

const checkoutRoot = realpathSync(resolvePath(__dirname, '../../../../..'));

// Order defines the offsets for numeric bases. Append new services to keep existing offsets stable.
const legacyPorts = {
  dev: 8080,
  site: 4200,
  app: 4201,
  preview: 4201,
  api: 3000,
  gateway: 3000,
  realtime: 3001,
  postgres: 5432,
  redis: 6379,
  minio: 9000,
  minioConsole: 9001,
  e2eApp: 4202,
  e2eAppGateway: 4203,
  e2eAuth: 4204,
  e2eApi: 3307,
  e2eGateway: 3317,
  e2eSite: 3320,
  browser: 9300,
  mailpit: 18025,
  vault: 4205,
  'vault-preview': 4205,
  auth: 4206,
  'auth-preview': 4206,
};

const services = Object.keys(legacyPorts);
const blockSize = 32;
const firstBase = 12000;
const blockCount = 560;
const maxBase = 65536 - blockSize;

function resolvePorts(root = checkoutRoot, override = process.env.DEV_PORT_BASE) {
  const hash = createHash('sha256').update(realpathSync(root)).digest('hex');
  const composeProject = `nive-local-${hash.slice(0, 16)}`;

  if (override === 'legacy') {
    return { base: override, ports: { ...legacyPorts }, composeProject };
  }

  const defaultBase = firstBase + (Number.parseInt(hash.slice(0, 8), 16) % blockCount) * blockSize;
  const base = Number(override ?? defaultBase);

  if (!/^\d+$/.test(override ?? String(base)) || base < 1024 || base > maxBase) {
    throw new Error(`DEV_PORT_BASE must be an integer from 1024 to ${maxBase}, or "legacy".`);
  }

  const ports = Object.fromEntries(services.map((name, offset) => [name, base + offset]));

  return { base, ports, composeProject };
}

function portInUseMessage(port, host = '127.0.0.1') {
  return `Port ${host}:${port} is already in use. Set DEV_PORT_BASE to a free port block and retry.`;
}

function assertPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = createServer();

    probe.once('error', (error) => {
      reject(error.code === 'EADDRINUSE' ? new Error(portInUseMessage(port, host)) : error);
    });
    probe.listen(port, host, () => probe.close(resolve));
  });
}

function playwrightPortCheck(...names) {
  return {
    command: `node tools/development/ports.mjs --check ${names.join(' ')}`,
    cwd: checkoutRoot,
    wait: { stdout: /^Ports available\.$/m },
    timeout: 10000,
  };
}

exports.checkoutRoot = checkoutRoot;
exports.resolvePorts = resolvePorts;
exports.portInUseMessage = portInUseMessage;
exports.assertPortAvailable = assertPortAvailable;
exports.playwrightPortCheck = playwrightPortCheck;
