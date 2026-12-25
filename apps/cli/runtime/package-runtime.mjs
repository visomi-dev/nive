import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = import.meta.dirname;
const workspace = join(root, '../../..');
const build = join(workspace, 'dist/apps/cli/runtime');
const release = join(workspace, 'dist/apps/cli/runtime-release');
const sources = {
  'package.json': join(root, 'package.json'),
  'manifest.json': join(root, 'manifest.json'),
  'README.md': join(root, 'README.md'),
  LICENSE: join(workspace, 'LICENSE'),
};
const entryPoints = ['agent.mjs', 'cli.mjs', 'gonive-mcp.mjs', 'main.mjs', 'telemetry-sender.mjs'];
const notices = 'THIRD_PARTY_NOTICES.txt';
const kind = process.argv[2];

assert(['npm', 'mcpb'].includes(kind), 'Choose npm or mcpb');

const temporary = mkdtempSync(join(tmpdir(), 'nive-release-'));

try {
  const staging = join(temporary, 'extension');
  const bundle = join(staging, 'bundle');
  const documents = ['README.md', 'LICENSE'];
  const scripts = readdirSync(build).filter((file) => file.endsWith('.mjs'));
  const files = [...scripts, notices];

  mkdirSync(bundle, { recursive: true });
  for (const file of documents) {
    copyFileSync(sources[file], join(staging, file));
  }
  for (const file of entryPoints) {
    assert(scripts.includes(file), `Missing runtime entry point ${file}`);
  }
  for (const file of scripts) {
    const content = readFileSync(join(build, file), 'utf8');

    assert(!content.includes(workspace) && !content.includes('sourceMappingURL='), `Private build path in ${file}`);
  }
  for (const file of files) {
    copyFileSync(join(build, file), join(bundle, file));
  }
  chmodSync(join(bundle, 'gonive-mcp.mjs'), 0o755);
  mkdirSync(release, { recursive: true });

  if (kind === 'npm') {
    copyFileSync(sources['package.json'], join(staging, 'package.json'));

    const packed = verifyNpmPackage(staging, ['package.json', ...documents], files);

    copyFileSync(join(temporary, packed), join(release, packed));
  } else {
    const manifest = JSON.parse(readFileSync(sources['manifest.json'], 'utf8'));
    const pkg = JSON.parse(readFileSync(sources['package.json'], 'utf8'));

    assert(typeof pkg.version === 'string' && pkg.version.length > 0, 'Missing package version');
    assert.equal(manifest.compatibility.runtimes.node, pkg.engines.node);
    assert(scripts.includes(manifest.server.entry_point.replace(/^bundle\//, '')));

    manifest.version = pkg.version;
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    const archive = join(temporary, 'nive.zip');
    const entries = ['manifest.json', ...documents, ...files.map((file) => `bundle/${file}`)];

    if (process.platform === 'win32') {
      execFileSync('tar.exe', ['-a', '-cf', archive, ...entries], { cwd: staging, windowsHide: true });
    } else {
      execFileSync('zip', ['-q', '-X', archive, ...entries], { cwd: staging });
    }

    const destination = join(release, 'nive.mcpb');

    copyFileSync(archive, destination);
    console.log(destination);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

function verifyNpmPackage(staging, documents, files) {
  const options = {
    cwd: temporary,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_PATH: '',
      NIVE_RUNTIME_DIR: join(temporary, 'runtime'),
      npm_config_cache: join(temporary, 'cache'),
      npm_config_update_notifier: 'false',
    },
  };
  const run = (...args) => execFileSync('npm', args, options);
  const [packed] = JSON.parse(run('pack', staging, '--offline', '--ignore-scripts', '--json'));
  const expected = [...documents, ...files.map((file) => `bundle/${file}`)].sort();

  assert.equal(packed.name, '@gonive/mcp');
  assert.deepEqual(packed.files.map(({ path }) => path).sort(), expected);
  assert.deepEqual(packed.bundled, []);

  run('install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename));

  const launch = ['exec', '--offline', '--yes', '--ignore-scripts', '--', packed.name];

  assert.match(run(...launch, '--help'), /^Usage: nive login /);

  const request = {
    jsonrpc: '2.0',
    method: 'initialize',
    id: 1,
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'pack-check', version: '1' } },
  };
  const response = execFileSync('npm', launch, { ...options, input: `${JSON.stringify(request)}\n` });
  const { serverInfo } = JSON.parse(response).result;

  assert.equal(serverInfo.name, 'nive-personal');
  assert.equal(serverInfo.version, packed.version);
  console.log(`${packed.filename}\n${expected.join('\n')}`);

  return packed.filename;
}
