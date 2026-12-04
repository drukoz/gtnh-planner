import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pack } from '../../../src/shared/types/pack.ts';
import { loadPack } from '../../../src/server/pack/load.ts';
import { diffPacks, type PackDiff } from '../../../src/server/pack/diff.ts';
import { makeExport, type ExportSpec } from '../../helpers/make-export.ts';
import { runCli } from '../../helpers/run-cli.ts';

const env = { GTNH_PLANNER_CONFIG: undefined };
const tmp = () => mkdtemp(join(tmpdir(), 'gp-diff-'));

// The CLI is a Node 24 program: `npm run pack:diff` runs `node src/server/cli/pack-diff.ts`, which needs native
// `.ts` entry execution and `import.meta.main` (package.json engines: `>=24.10.0 <25`). `run-cli` spawns that same
// command, so these CLI tests need Node 24 too; they are skipped on an older runner, exactly like the CLI tests in
// tests/unit/cli/pack-info.test.ts, which the older Node breaks the same way.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

const M = 3628800;
const item = (id: string, m: number, dn: string) => ({ id, m, dn, gtPrefix: 'ingot', gtMat: 'Iron', gtAmt: M });
const map = (id: string, recipes: number) => ({ id, dn: id, amps: 1, recipes });
const machine = (id: number, name: string) => ({
  id, name, cls: 'gregtech.api.metatileentity.implementations.MTEBasicMachineWithRecipe', dn: name,
  item: 0, kind: 'basic' as const, tier: 1, voltage: 32, amps: 1, maps: ['gt.recipe.macerator'],
});

/** The old export: three items, three maps, four machines, a set of mods. */
function oldSpec(): ExportSpec {
  return {
    manifest: { packVersion: '2.9.0-RC-1', gtVersion: '5.09.54.183', mods: { gregtech: '5.09.54.183', oldmod: '1.0.0', shared: '3.0', baddie: '9.9' } },
    items: [item('minecraft:iron_ingot', 0, 'Iron Ingot'), item('gregtech:gt.metaitem.01', 2032, 'Iron Dust'), item('gregtech:gt.metaitem.01', 11305, 'Steel Ingot')],
    recipeMaps: [map('gt.recipe.macerator', 1), map('gt.recipe.blastfurnace', 10), map('gt.recipe.oldmap', 2)],
    machines: [machine(50, 'macerator'), machine(60, 'e_furnace'), machine(70, 'centrifuge'), machine(1000, 'blastfurnace')],
  };
}

/** The new export: one item, one map and one machine added, one of each removed, versions and counts moved. */
function newSpec(): ExportSpec {
  return {
    manifest: { packVersion: '2.9.0', gtVersion: '5.09.55.0', mods: { gregtech: '5.09.55.0', shared: '3.0', newmod: '0.2.0', baddie: '8.0' } },
    items: [
      item('minecraft:iron_ingot', 0, 'Iron Ingot'), item('gregtech:gt.metaitem.01', 2032, 'Iron Dust'),
      item('gregtech:gt.metaitem.01', 11305, 'Steel Ingot'), item('minecraft:gold_ingot', 0, 'Gold Ingot'),
    ],
    recipeMaps: [map('gt.recipe.macerator', 2), map('gt.recipe.blastfurnace', 3), map('gt.recipe.newmap', 1)],
    machines: [machine(50, 'macerator'), machine(60, 'e_furnace'), machine(1000, 'blastfurnace'), machine(1246, 'wire.tin')],
  };
}

/** Load both specs as exports on disk and diff the old against the new. */
async function diffOf(old: ExportSpec, next: ExportSpec): Promise<{ diff: PackDiff; a: Pack; b: Pack }> {
  const root = await tmp();
  const a = await loadPack(await makeExport(join(root, 'old'), old));
  const b = await loadPack(await makeExport(join(root, 'new'), next));
  return { diff: diffPacks(a, b), a, b };
}

const EXPECTED: PackDiff = {
  packVersion: { from: '2.9.0-RC-1', to: '2.9.0' },
  gtVersion: { from: '5.09.54.183', to: '5.09.55.0' },
  items: { from: 3, to: 4 },
  modsAdded: ['newmod'],
  modsRemoved: ['oldmod'],
  modsChanged: [
    { id: 'baddie', from: '9.9', to: '8.0' },
    { id: 'gregtech', from: '5.09.54.183', to: '5.09.55.0' },
  ],
  mapsAdded: ['gt.recipe.newmap'],
  mapsRemoved: ['gt.recipe.oldmap'],
  mapsRecipeCountChanged: [
    { id: 'gt.recipe.blastfurnace', from: 10, to: 3, delta: -7 },
    { id: 'gt.recipe.macerator', from: 1, to: 2, delta: 1 },
  ],
  machinesAdded: ['gt:1246'],
  machinesRemoved: ['gt:70'],
};

describe('diffPacks', () => {
  it('reports the mods, maps, map recipe counts, machines, items and versions a new pack changed', async () => {
    const { diff } = await diffOf(oldSpec(), newSpec());
    expect(diff).toEqual(EXPECTED);
  });

  it('orders the map recipe-count list by the size of the change, biggest first, then by id', async () => {
    const old = oldSpec();
    const next = newSpec();
    // a third map whose count changes by exactly 7, the same as blastfurnace, to pin the id tie-break
    next.recipeMaps!.push(map('gt.recipe.abc', 5));
    old.recipeMaps!.push(map('gt.recipe.abc', 12));   // delta -7
    const { diff } = await diffOf(old, next);
    expect(diff.mapsRecipeCountChanged.map((m) => m.id)).toEqual([
      'gt.recipe.abc',         // |−7|, 'abc' < 'blastfurnace'
      'gt.recipe.blastfurnace',   // |−7|
      'gt.recipe.macerator',   // |+1|
    ]);
  });

  it('is deterministic: the same two packs give the identical diff twice', async () => {
    const { diff } = await diffOf(oldSpec(), newSpec());
    expect(diffPacks(await loadPackOf(oldSpec()), await loadPackOf(newSpec()))).toEqual(diff);
  });

  it('is empty for two identical exports', async () => {
    const { diff } = await diffOf(oldSpec(), oldSpec());
    expect(diff).toEqual({
      packVersion: { from: '2.9.0-RC-1', to: '2.9.0-RC-1' },
      gtVersion: { from: '5.09.54.183', to: '5.09.54.183' },
      items: { from: 3, to: 3 },
      modsAdded: [], modsRemoved: [], modsChanged: [],
      mapsAdded: [], mapsRemoved: [], mapsRecipeCountChanged: [],
      machinesAdded: [], machinesRemoved: [],
    });
  });
});

async function loadPackOf(spec: ExportSpec): Promise<Pack> {
  return loadPack(await makeExport(join(await tmp(), 'p'), spec));
}

describe.skipIf(NODE_MAJOR < 24)('pack-diff CLI', () => {
  it('prints a plain-text diff of two export dirs', async () => {
    const root = await tmp();
    const dirA = await makeExport(join(root, 'old'), oldSpec());
    const dirB = await makeExport(join(root, 'new'), newSpec());
    const r = await runCli('pack-diff', [dirA, dirB], { cwd: root, env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Pack version:  2.9.0-RC-1 → 2.9.0');
    expect(r.stdout).toContain('GregTech:      5.09.54.183 → 5.09.55.0');
    expect(r.stdout).toContain('Items:         3 → 4');
    expect(r.stdout).toContain('Mods added (1):\n  + newmod 0.2.0');
    expect(r.stdout).toContain('Mods changed (2):\n  ~ baddie  9.9 → 8.0\n  ~ gregtech  5.09.54.183 → 5.09.55.0');
    expect(r.stdout).toContain('~ gt.recipe.blastfurnace  10 → 3  (-7)');
    expect(r.stdout).toContain('Machines added (1):\n  + gt:1246');
    expect(r.stdout).toContain('Machines removed (1):\n  - gt:70');
  });

  it('shows "none" for a list an update leaves untouched', async () => {
    const root = await tmp();
    const dirA = await makeExport(join(root, 'a'), oldSpec());
    const dirB = await makeExport(join(root, 'b'), oldSpec());   // identical: every list is empty
    const r = await runCli('pack-diff', [dirA, dirB], { cwd: root, env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Mods added:  none');
    expect(r.stdout).toContain('Machines removed:  none');
  });

  it('prints the whole PackDiff as JSON with --json', async () => {
    const root = await tmp();
    const dirA = await makeExport(join(root, 'old'), oldSpec());
    const dirB = await makeExport(join(root, 'new'), newSpec());
    const r = await runCli('pack-diff', ['--json', dirA, dirB], { cwd: root, env });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(EXPECTED);
  });

  it('compares the active export with --from-active', async () => {
    const root = await tmp();
    const active = await makeExport(join(root, 'data', 'export', 'old'), oldSpec());
    const dirB = await makeExport(join(root, 'new'), newSpec());
    await mkdir(join(root, 'data'), { recursive: true });
    await writeFile(join(root, 'data', 'config.json'), JSON.stringify({ dataDir: 'data', serverFolder: null, activeExportId: 'old' }));
    const r = await runCli('pack-diff', ['--from-active', dirB], { cwd: root, env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Items:         3 → 4');
    expect(active).toBeTruthy();
  });

  it('exits 2 on bad arguments and 1 when the active export is missing', async () => {
    const root = await tmp();
    const dirA = await makeExport(join(root, 'old'), oldSpec());
    const tooFew = await runCli('pack-diff', [dirA], { cwd: root, env });
    expect(tooFew.code).toBe(2);
    expect(tooFew.stderr).toContain('give two export folders');
    const noActive = await runCli('pack-diff', ['--from-active', dirA], { cwd: root, env: { ...env, GTNH_PLANNER_CONFIG: join(root, 'missing.json') } });
    expect(noActive.code).toBe(1);
    expect(noActive.stderr).toContain('No active export.');
    const broken = await runCli('pack-diff', [join(root, 'nope'), dirA], { cwd: root, env });
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('Cannot load the export in');
  });
});
