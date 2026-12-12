import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';

import { testComposeProvider, testEngine, testProjectPrefix, validateTestCompose } from './compose';
import type { TestCompose } from './compose';

const execute = promisify(execFile);
const projectLabels = ['com.docker.compose.project', 'io.podman.compose.project'];
const ownerLabel = 'dev.nive.testing.owner';
const imageLabel = 'dev.nive.testing.image=true';
const stackOwnerLabel = 'dev.testing.owner';
const legacyImage = /^(?:localhost\/)?(nive-test-[a-z0-9_-]+)[-_](?:app|database-init):latest$/;
const resourceKinds = ['container', 'network', 'volume'] as const;

type ResourceKind = (typeof resourceKinds)[number];
type Engine = ReturnType<typeof testEngine>;
type RunCommand = (args: string[]) => Promise<string>;
type Report = (message: string) => void;

type Inspection = {
  Id?: string;
  Name?: string;
  name?: string;
  Created?: string;
  CreatedAt?: string;
  created?: string;
  Config?: { Labels?: Record<string, string> };
  Labels?: Record<string, string>;
  labels?: Record<string, string>;
  State?: { Running?: boolean; Paused?: boolean; Restarting?: boolean };
};

type Resource = {
  kind: ResourceKind;
  id: string;
  project: string;
  created: number;
  running: boolean;
  owner?: string;
  environmentFile?: string;
};

async function command(engine: Engine, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execute(engine, args, {
    timeout: 30_000,
    maxBuffer: 20 * 1024 * 1024,
    ...(signal ? { signal, killSignal: 'SIGKILL' } : {}),
  });

  return stdout.trim();
}

async function listResourceIds(run: RunCommand, kind: ResourceKind, project?: string): Promise<string[]> {
  const list = await run([
    kind,
    'ls',
    ...(kind === 'container' ? ['--all', '--no-trunc'] : []),
    '--format',
    kind === 'container' ? '{{.Names}} {{.ID}}' : '{{.Name}} {{.Name}}',
  ]);

  // Filter before inspection so another project's teardown cannot interrupt our sweep.
  return list.split('\n').flatMap((entry) => {
    const [name, id] = entry.split(' ');
    const matchesProject = project ? name.startsWith(`${project}-`) || name.startsWith(`${project}_`) : true;

    return name.startsWith(testProjectPrefix) && matchesProject && id ? [id] : [];
  });
}

async function inspectResources(run: RunCommand, kind: ResourceKind, ids: string[], project?: string) {
  if (!ids.length) {
    return [];
  }

  const output = await run([kind, 'inspect', ...ids]);
  const inspected: Inspection[] = JSON.parse(output);

  return inspected.map((item) => inspectResource(kind, item, project)).filter((resource) => resource !== undefined);
}

async function listResources(run: RunCommand, kind: ResourceKind, project?: string): Promise<Resource[]> {
  const ids = await listResourceIds(run, kind, project);

  try {
    const resources = await inspectResources(run, kind, ids, project);

    return resources;
  } catch (error) {
    // Another fixture can finish its teardown between list and inspect.
    const current = await listResourceIds(run, kind, project);
    const remaining = ids.filter((id) => current.includes(id));

    if (remaining.length === ids.length) {
      throw error;
    }

    return inspectResources(run, kind, remaining, project);
  }
}

function inspectResource(kind: ResourceKind, item: Inspection, project?: string): Resource | undefined {
  const labels = item.Config?.Labels ?? item.Labels ?? item.labels ?? {};
  const projects = [...new Set(projectLabels.map((key) => labels[key]).filter(Boolean))];
  const [name] = projects;
  const id = [item.Id, item.Name, item.name].find(Boolean);

  if (
    projects.length !== 1 ||
    !name.startsWith(testProjectPrefix) ||
    (project !== undefined && name !== project) ||
    stackOwnerLabel in labels ||
    !id
  ) {
    return;
  }

  const { Running, Paused, Restarting } = item.State ?? {};
  const created = item.Created ?? item.CreatedAt ?? item.created;

  return {
    kind,
    id,
    project: name,
    created: Date.parse(created ?? ''),
    running: [Running, Paused, Restarting].includes(true),
    owner: labels[ownerLabel],
    environmentFile: labels['com.docker.compose.project.environment_file'],
  };
}

async function resourcesByProject(run: RunCommand, project?: string) {
  const resources = await Promise.all(resourceKinds.map((kind) => listResources(run, kind, project)));
  const projects = new Map<string, Resource[]>();

  for (const resource of resources.flat()) {
    const entries = projects.get(resource.project) ?? [];

    entries.push(resource);
    projects.set(resource.project, entries);
  }

  return projects;
}

function missingLegacyDirectory(project: string, file?: string) {
  return Boolean(
    file &&
    isAbsolute(file) &&
    basename(file) === 'compose.env' &&
    basename(dirname(file)).toLowerCase() === project &&
    !statSync(dirname(file), { throwIfNoEntry: false }),
  );
}

function ownerStatus({ project, owner, environmentFile }: Resource) {
  if (!owner) {
    return missingLegacyDirectory(project, environmentFile) ? 'missing-legacy' : 'unknown';
  }

  const [host, pid, directory] = JSON.parse(owner) as [string, number, string];

  if (host !== hostname() || !Number.isSafeInteger(pid) || pid < 1 || basename(directory).toLowerCase() !== project) {
    return 'unknown';
  }

  try {
    process.kill(pid, 0);
  } catch (error) {
    // A PID we cannot signal may still belong to a live owner.
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'active';
  }

  return 'active';
}

function staleHours() {
  const hours = Number(process.env['TEST_STALE_HOURS']);

  return Number.isFinite(hours) && hours > 0 ? hours : 6;
}

async function removeResources(run: RunCommand, resources: Resource[], force: boolean, report?: Report) {
  const forceFlags = force ? ['--force'] : [];
  let complete = true;

  for (const kind of resourceKinds) {
    const ids = resources.filter((resource) => resource.kind === kind).map((resource) => resource.id);

    if (!ids.length) {
      continue;
    }

    const flags = kind === 'container' ? ['--volumes', ...forceFlags] : [];

    try {
      await run([kind, 'rm', ...flags, ...ids]);

      ids.forEach((id) => report?.(`Removed ${kind} ${id}`));
    } catch {
      complete = false;
    }
  }

  if (!complete) {
    throw new Error('isolated_fixture_resource_cleanup_failed');
  }
}

async function removeLegacyImages(
  run: RunCommand,
  shouldRemove: (project: string) => boolean,
  report?: Report,
  prefix = testProjectPrefix,
) {
  const refs = await run(['image', 'ls', '--filter', `reference=*${prefix}*`, '--format', '{{.Repository}}:{{.Tag}}']);
  const owned = refs.split('\n').filter((ref) => {
    const project = legacyImage.exec(ref)?.[1];

    return project && shouldRemove(project);
  });

  if (!owned.length) {
    return;
  }

  await run(['image', 'rm', ...owned]);

  owned.forEach((ref) => report?.(`Removed legacy image ${ref}`));
}

async function pruneDanglingImages(engine: Engine, report?: Report) {
  const output = await command(engine, ['image', 'prune', '--force', '--filter', `label=${imageLabel}`]);

  for (const id of output.match(/(?:sha256:)?[a-f0-9]{64}\b/g) ?? []) {
    report?.(`Removed dangling test image ${id}`);
  }
}

export async function cleanupTestProject(owner: TestCompose) {
  validateTestCompose(owner);
  const engine = testEngine(owner.provider);
  // Share one deadline across discovery and removal, including fallback after a stalled Compose down.
  const signal = AbortSignal.timeout(20_000);
  const run = (args: string[]) => {
    signal.throwIfAborted();

    return command(engine, args, signal);
  };
  const projects = await resourcesByProject(run, owner.project);

  await removeResources(run, projects.get(owner.project) ?? [], true);

  await removeLegacyImages(run, (project) => project === owner.project, undefined, owner.project);
}

export async function pruneTestBuildImages(owner: TestCompose) {
  validateTestCompose(owner);

  await pruneDanglingImages(testEngine(owner.provider));
}

type SweepOptions = {
  provider?: TestCompose['provider'];
  manual?: boolean;
  force?: boolean;
  report?: Report;
};

export async function sweepTestFixtures({
  provider = testComposeProvider(),
  manual = false,
  force = false,
  report,
}: SweepOptions = {}): Promise<boolean> {
  const engine = testEngine(provider);
  const run = (args: string[]) => command(engine, args);
  const cutoff = Date.now() - staleHours() * 60 * 60 * 1000;
  let complete = true;
  const attempt = async (action: () => Promise<void> | void) => {
    try {
      await action();
    } catch {
      complete = false;
    }
  };

  await attempt(async () => {
    const projects = await resourcesByProject(run);
    const stale = new Map<string, Resource[]>();

    for (const [project, resources] of projects) {
      await attempt(() => {
        const running = resources.some((resource) => resource.running);
        const owners = new Set(resources.map(ownerStatus));
        const abandoned = owners.has('dead') || (!running && owners.has('missing-legacy'));
        const old = resources.every((resource) => resource.created < cutoff);

        if (owners.has('active') || (manual ? !force && running : !abandoned && !old)) {
          return;
        }

        stale.set(project, resources);
      });
    }

    await attempt(() => removeResources(run, [...stale.values()].flat(), !manual || force, report));

    if (manual || stale.size) {
      await attempt(() =>
        removeLegacyImages(run, (project) => stale.has(project) || (manual && !projects.has(project)), report),
      );
    }
  });

  if (manual) {
    await attempt(() => pruneDanglingImages(engine, report));
  }

  if (!complete) {
    process.stderr.write('isolated_fixture_sweep_incomplete\n');
  }

  return complete;
}
