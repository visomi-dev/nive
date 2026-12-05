import { execFile } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupTestProject, pruneTestBuildImages, sweepTestFixtures } from './cleanup';
import type { TestCompose } from './compose';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const project = 'nive-test-abandoned';
const other = 'nive-test-other';
const dockerLabel = 'com.docker.compose.project';
const podmanLabel = 'io.podman.compose.project';
const label = 'dev.nive.testing.owner';
const digest = 'a'.repeat(64);
const old = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
const recent = new Date().toISOString();
const owner: TestCompose = {
  provider: 'podman-compose',
  project,
  directory: join(tmpdir(), project),
  telemetryDirectory: tmpdir(),
  app: 'web-api',
};

type Entry = {
  id: string;
  labels: Record<string, string>;
  inspection: object;
};

let entries: Record<string, Entry[]>;
let images: string[];
let pruneOutput: string;
let fail: (args: string[]) => boolean;

const calls = () => vi.mocked(execFile).mock.calls.map((call) => call[1]);
const removals = () => calls().filter((args) => args?.[1] === 'rm');

function container(id: string, labels: Record<string, string>, created: string, state = {}) {
  entries.container.push({
    id,
    labels,
    inspection: { Id: id, Config: { Labels: labels }, Created: created, State: state },
  });
}

function volume(id: string, labels: Record<string, string>, created = old) {
  entries.volume.push({ id, labels, inspection: { Name: id, Labels: labels, CreatedAt: created } });
}

function network(id: string, labels: Record<string, string>, created = old) {
  entries.network.push({ id, labels, inspection: { name: id, labels, created } });
}

beforeEach(() => {
  vi.stubEnv('TEST_COMPOSE_CLI', undefined);
  vi.stubEnv('TEST_STALE_HOURS', undefined);
  entries = { container: [], volume: [], network: [] };
  images = [];
  pruneOutput = '';
  fail = () => false;
  vi.mocked(execFile)
    .mockReset()
    .mockImplementation(((
      _command: string,
      args: string[],
      _options: object,
      callback: (error: Error | null, output?: { stdout: string; stderr: string }) => void,
    ) => {
      const [kind, operation, ...rest] = args;
      let stdout = '';

      if (fail(args)) {
        callback(new Error('SYNTHETIC_PRIVATE_ENGINE_ERROR'));

        return;
      }

      if (kind === 'image') {
        stdout = operation === 'prune' ? pruneOutput : images.join('\n');
      } else if (operation === 'inspect') {
        stdout = JSON.stringify(
          entries[kind].filter((entry) => rest.includes(entry.id)).map((entry) => entry.inspection),
        );
      } else if (operation === 'ls') {
        stdout = entries[kind]
          .map(({ labels, id }) => {
            const composeProject = labels[dockerLabel] ?? labels[podmanLabel];
            const name = id.startsWith('visomi-auth-test-') ? id : `${composeProject}_${id}`;

            return `${name} ${id}`;
          })
          .join('\n');
      }

      callback(null, { stdout, stderr: '' });
    }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('automatic fixture sweep', () => {
  it('cleans old labeled projects and volume-only leftovers while protecting recent and unrelated resources', async () => {
    container('abandoned', { [dockerLabel]: project, [podmanLabel]: project }, old, { Running: true });
    container('recent', { [podmanLabel]: other }, recent, { Running: true });
    container('unrelated', { [dockerLabel]: 'nive-dev-test' }, old, { Running: true });
    container('stack-owned', { [dockerLabel]: project, 'dev.testing.owner': 'foreign' }, old);
    volume('stack-data', { [podmanLabel]: 'visomi-auth-test-foreign', [label]: 'foreign' });
    network('visomi-auth-test-foreign_default', { [podmanLabel]: project });
    container('conflicting', { [dockerLabel]: project, [podmanLabel]: 'nive-dev-test' }, old);
    volume('abandoned-data', { [podmanLabel]: project });
    volume('volume-only', { [dockerLabel]: 'nive-test-volume-only' });
    volume('recent-data', { [dockerLabel]: other });
    const unknownAgeLabels = { [dockerLabel]: 'nive-test-unknown-age' };

    entries.volume.push({
      id: 'unknown-age',
      labels: unknownAgeLabels,
      inspection: { Name: 'unknown-age', Labels: unknownAgeLabels },
    });
    network('abandoned-net', { [podmanLabel]: project });
    network('jellyfin-lan', { [dockerLabel]: 'jellyfin-lan' });
    entries.volume.push({ id: 'unknown', labels: { [dockerLabel]: project }, inspection: {} });
    entries.volume.push({
      id: 'unnamed',
      labels: { [dockerLabel]: project },
      inspection: { Labels: { [dockerLabel]: project } },
    });
    images = [`localhost/${project}-app:latest`, `${other}-app:latest`, 'nive-dev-app:latest'];

    const complete = await sweepTestFixtures();

    expect(complete).toBe(true);
    expect(removals()).toEqual([
      ['container', 'rm', '--volumes', '--force', 'abandoned'],
      ['network', 'rm', 'abandoned-net'],
      ['volume', 'rm', 'abandoned-data', 'volume-only'],
      ['image', 'rm', `localhost/${project}-app:latest`],
    ]);
    expect(calls()).not.toContainEqual(['image', 'prune', '--force', '--filter', 'label=dev.nive.testing.image=true']);
  });

  it('preserves an old live project and cleans a recent running orphan as soon as its owner exits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-test-unit-'));
    const name = basename(directory).toLowerCase();
    const kill = process.kill;
    const deadPid = 987654;

    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === deadPid) {
        throw Object.assign(new Error('synthetic_missing_process'), { code: 'ESRCH' });
      }

      return kill(pid, signal);
    });
    container('live', { [dockerLabel]: name, [label]: JSON.stringify([hostname(), process.pid, directory]) }, old);
    container(
      'dead',
      { [dockerLabel]: project, [label]: JSON.stringify([hostname(), deadPid, owner.directory]) },
      recent,
      {
        Running: true,
      },
    );
    volume('orphaned-data', { [dockerLabel]: project }, recent);

    try {
      const complete = await sweepTestFixtures();

      expect(complete).toBe(true);
      expect(removals()).toEqual([
        ['container', 'rm', '--volumes', '--force', 'dead'],
        ['volume', 'rm', 'orphaned-data'],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('protects live owners when their directories are gone, even during a forced manual sweep', async () => {
    for (const [id, name, running] of [
      ['stopped', project, false],
      ['running', other, true],
    ] as const) {
      container(
        id,
        { [dockerLabel]: name, [label]: JSON.stringify([hostname(), process.pid, join(tmpdir(), name)]) },
        recent,
        { Running: running },
      );
    }

    await sweepTestFixtures();

    await sweepTestFixtures({ manual: true, force: true });

    expect(removals()).toEqual([]);
  });

  it('uses Docker Compose environment-file labels to recover stopped legacy projects', async () => {
    const envLabel = 'com.docker.compose.project.environment_file';
    const directory = await mkdtemp(join(tmpdir(), 'nive-test-legacy-'));
    const activeProject = basename(directory).toLowerCase();

    container('stopped', { [dockerLabel]: project, [envLabel]: join(owner.directory, 'compose.env') }, recent);
    container('running', { [dockerLabel]: other, [envLabel]: join(tmpdir(), other, 'compose.env') }, recent, {
      Running: true,
    });
    container('present', { [dockerLabel]: activeProject, [envLabel]: join(directory, 'compose.env') }, recent);
    container('wrong-project', { [dockerLabel]: other, [envLabel]: join(owner.directory, 'compose.env') }, recent);
    container('wrong-file', { [dockerLabel]: other, [envLabel]: join(tmpdir(), other, 'other.env') }, recent);
    container('relative', { [dockerLabel]: other, [envLabel]: join(other, 'compose.env') }, recent);

    try {
      await sweepTestFixtures();

      expect(removals()).toEqual([['container', 'rm', '--volumes', '--force', 'stopped']]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses a positive age override and falls back to age when the owner is unknown', async () => {
    vi.stubEnv('TEST_STALE_HOURS', '0.25');
    const hourOld = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    container(
      'foreign-host',
      { [dockerLabel]: project, [label]: JSON.stringify(['other-host', 42, owner.directory]) },
      hourOld,
    );
    container(
      'invalid-pid',
      { [dockerLabel]: project, [label]: JSON.stringify([hostname(), -1, owner.directory]) },
      hourOld,
    );
    container(
      'fractional-pid',
      { [dockerLabel]: project, [label]: JSON.stringify([hostname(), 1.5, owner.directory]) },
      hourOld,
    );
    container(
      'wrong-path',
      { [dockerLabel]: project, [label]: JSON.stringify([hostname(), 42, '/synthetic/wrong']) },
      hourOld,
    );

    await sweepTestFixtures({ provider: 'docker' });

    expect(removals()).toEqual([
      ['container', 'rm', '--volumes', '--force', 'foreign-host', 'invalid-pid', 'fractional-pid', 'wrong-path'],
    ]);
    expect(vi.mocked(execFile).mock.calls.every(([engine]) => engine === 'docker')).toBe(true);
  });

  it('protects an old fixture when the owner process exists but cannot be signaled', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('synthetic_unknown_liveness'), { code: 'EPERM' });
    });
    vi.stubEnv('TEST_STALE_HOURS', '-1');
    container('old', { [dockerLabel]: project, [label]: JSON.stringify([hostname(), 42, owner.directory]) }, old);

    await sweepTestFixtures();

    expect(removals()).toEqual([]);
  });

  it('logs a controlled warning and attempts the other resource kinds after a failed removal', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    container('failed', { [podmanLabel]: project }, old);
    volume('removable', { [podmanLabel]: other });
    fail = (args) => args[1] === 'rm' && args.includes('failed');

    const complete = await sweepTestFixtures();

    expect(complete).toBe(false);
    expect(stderr).toHaveBeenCalledExactlyOnceWith('isolated_fixture_sweep_incomplete\n');
    expect(removals()).toContainEqual(['volume', 'rm', 'removable']);
    expect(calls()).not.toContainEqual(['image', 'prune', '--force', '--filter', 'label=dev.nive.testing.image=true']);
  });

  it('continues sweeping when a project exits between list and inspect', async () => {
    container('disappearing', { [dockerLabel]: other }, old);
    container('stale', { [dockerLabel]: project }, old);

    fail = (args) => {
      if (args[1] === 'inspect' && args.includes('disappearing')) {
        entries.container.shift();

        return true;
      }

      return false;
    };

    const complete = await sweepTestFixtures();

    expect(complete).toBe(true);
    expect(removals()).toEqual([['container', 'rm', '--volumes', '--force', 'stale']]);
  });

  it('reports a controlled failure when the listed resource still exists but inspect fails', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    container('failing-inspect', { [dockerLabel]: project }, old);
    fail = (args) => args[1] === 'inspect';

    const complete = await sweepTestFixtures();

    expect(complete).toBe(false);
    expect(stderr).toHaveBeenCalledExactlyOnceWith('isolated_fixture_sweep_incomplete\n');
    expect(removals()).toEqual([]);
  });
});

describe('manual fixture sweep and owned teardown', () => {
  it.each([false, true])(
    'removes stopped projects immediately with force=%s and reports scoped removals',
    async (force) => {
      const report = vi.fn();

      container('stopped', { [dockerLabel]: project }, recent);
      container('paused', { [dockerLabel]: other }, recent, { Running: false, Paused: true });
      container('restarting', { [dockerLabel]: other }, recent, { Running: false, Paused: false, Restarting: true });
      volume('recent-volume', { [dockerLabel]: project }, recent);
      images = [
        `localhost/${project}_database-init:latest`,
        `${other}-app:latest`,
        'nive-test-image-only-app:latest',
        'localhost/nive-test-app:web-api-stable',
        'docker.io/other/nive-test-abandoned-app:latest',
      ];
      pruneOutput = `Deleted: sha256:${digest}\nTotal reclaimed space: 42MB`;

      const complete = await sweepTestFixtures({ manual: true, force, report });

      expect(complete).toBe(true);
      expect(report).toHaveBeenCalledWith('Removed container stopped');
      expect(report).toHaveBeenCalledWith('Removed volume recent-volume');
      expect(report).toHaveBeenCalledWith(`Removed legacy image localhost/${project}_database-init:latest`);
      expect(report).toHaveBeenCalledWith('Removed legacy image nive-test-image-only-app:latest');
      expect(report).toHaveBeenCalledWith(`Removed dangling test image sha256:${digest}`);

      const runningRemovals = removals().filter((args) =>
        ['paused', `${other}-app:latest`].some((value) => args?.includes(value)),
      );

      expect(runningRemovals).toEqual(
        force
          ? [
              ['container', 'rm', '--volumes', '--force', 'stopped', 'paused', 'restarting'],
              [
                'image',
                'rm',
                `localhost/${project}_database-init:latest`,
                `${other}-app:latest`,
                'nive-test-image-only-app:latest',
              ],
            ]
          : [],
      );

      if (!force) {
        expect(removals()).toContainEqual(['container', 'rm', '--volumes', 'stopped']);
      }
    },
  );

  it('cleans only the owned project after Compose down', async () => {
    volume('remaining', { [dockerLabel]: project });
    volume('unrelated', { [dockerLabel]: other });
    entries.volume.push({
      id: 'raced',
      labels: { [dockerLabel]: project },
      inspection: { Name: 'raced', Labels: { [dockerLabel]: other } },
    });
    images = [`${project}-app:latest`, `${other}-app:latest`];

    await cleanupTestProject(owner);

    expect(removals()).toEqual([
      ['volume', 'rm', 'remaining'],
      ['image', 'rm', `${project}-app:latest`],
    ]);
    expect(calls()).toContainEqual([
      'image',
      'ls',
      '--filter',
      `reference=*${project}*`,
      '--format',
      '{{.Repository}}:{{.Tag}}',
    ]);
    expect(calls()).not.toContainEqual(['image', 'prune', '--force', '--filter', 'label=dev.nive.testing.image=true']);
  });

  it('leaves the engine unchanged when Compose already removed every owned resource', async () => {
    await cleanupTestProject(owner);

    expect(calls().every((args) => args?.[1] === 'ls')).toBe(true);
  });

  it('prunes only labeled dangling images after a fixture build', async () => {
    pruneOutput = digest;

    await pruneTestBuildImages(owner);

    expect(calls()).toEqual([['image', 'prune', '--force', '--filter', 'label=dev.nive.testing.image=true']]);
  });
});
