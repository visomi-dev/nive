import { type Durations, median } from './durations';
import type { CiSelection } from './execution';
import type { Inventory, Selection } from './impact';

const authGroupLimit = 3;

export function authCiGroups(job: Selection, inventory: Inventory, durations: Durations): CiSelection[] {
  if (job.specs === 'none') {
    return [];
  }

  const selected = job.specs === 'all' ? undefined : new Set(job.specs);
  const counts = new Map<string, number>();

  for (const { file, browsers } of inventory.specs) {
    if (browsers.includes(job.browser) && (!selected || selected.has(file))) {
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }

  const measured = durations[job.browser] ?? {};
  const fallback = median(Object.values(measured));
  const files = [...counts.keys()]
    .sort()
    .map((file) => ({ file, weight: measured[file] ?? fallback ?? counts.get(file)! }))
    .sort((a, b) => b.weight - a.weight);
  const groups = Array.from({ length: Math.min(authGroupLimit, files.length) }, () => ({
    weight: 0,
    specs: [] as string[],
  }));

  for (const [index, { file, weight }] of files.entries()) {
    // Seed each group once, including when reports contain zero-millisecond samples.
    const lightest = groups[index] ?? groups.reduce((best, group) => (group.weight < best.weight ? group : best));

    lightest.specs.push(file);
    lightest.weight += weight;
  }

  return groups.map(({ specs }, index) => ({
    ...job,
    specs: specs.sort(),
    group: `${index + 1}/${authGroupLimit}`,
  }));
}
