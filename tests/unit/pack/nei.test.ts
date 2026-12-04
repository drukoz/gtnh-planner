// The NEI recipe dump loader (task N2, architecture §6.3 entry 56): a dump merged into an export, and a dump that is a
// pack of its own. `sampleDumpSpec()` is one GT handler the export covers, the four vanilla-shaped handlers, a mod
// handler with a GregTech and a mod catalyst, a handler with no catalyst, and a recipe of a handler the dump does not
// name; `smallExportSpec()` is the export it merges into.

import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NO_MTE_ID } from '../../../src/shared/ids.ts';
import type { Pack, Recipe } from '../../../src/shared/types/pack.ts';
import { loadPack } from '../../../src/server/pack/load.ts';
import { isNeiDumpDir, readNeiDump } from '../../../src/server/pack/nei.ts';
import { NEI_FILES } from '../../../src/server/pack/nei-format.ts';
import { makeExport, writeJsonlGz, type ExportSpec } from '../../helpers/make-export.ts';
import { makePack } from '../../helpers/make-pack.ts';
import { makeNeiDump, type NeiDumpSpec } from '../../helpers/make-nei-dump.ts';
import { sampleExportSpec } from '../../helpers/sample-export.ts';

const tmp = () => mkdtemp(join(tmpdir(), 'gp-nei-'));
const BASIC_MACHINE = 'gregtech.api.metatileentity.implementations.MTEBasicMachineWithRecipe';

const idsOf = (pack: Pack): string[] => pack.recipes.map((r) => r.id);
const warningsWith = (pack: Pack, text: string): string[] => (pack.warnings ?? []).filter((w) => w.includes(text));

/** A small export: the macerator map with one recipe, its GT machine, the iron ingot, the iron dust and the machine block. */
function smallExportSpec(): ExportSpec {
  return {
    items: [
      { id: 'minecraft:iron_ingot', m: 0, dn: 'Iron Ingot', od: ['ingotIron'] },   // 0
      { id: 'gregtech:gt.blockmachines', m: 50, dn: 'Basic Macerator' },   // 1
      { id: 'gregtech:gt.metaitem.01', m: 2032, dn: 'Iron Dust', od: ['dustIron'] },   // 2
    ],
    oreDict: [{ ore: 'ingotIron', items: [0] }, { ore: 'dustIron', items: [2] }],
    recipeMaps: [{ id: 'gt.recipe.macerator', dn: 'Pulverization', amps: 1 }],
    recipesGt: [{ map: 0, in: [[0, 1]], out: [[2, 1]], fin: [], fout: [], eut: 2, dur: 100 }],
    machines: [{
      id: 50, name: 'basicmachine.macerator.tier.01', cls: BASIC_MACHINE, dn: 'Basic Macerator', item: 1,
      kind: 'basic', tier: 1, voltage: 32, amps: 1, maps: ['gt.recipe.macerator'],
    }],
  };
}

/**
 * A dump of two mods' handlers: item indices are the dump's own (0 and 2 are items the export has too), the handlers
 * are GregTech's (a map the export has), vanilla crafting (an overlay id the export covers), a mod handler with a mod
 * and a GregTech catalyst, a handler with no catalyst, and one recipe of a handler no line names.
 */
function sampleDumpSpec(): NeiDumpSpec {
  return {
    manifest: { warnings: ['handler modA:Broken failed to walk, it wrote no recipes'] },
    items: [
      { id: 'minecraft:iron_ingot', m: 0, dn: 'Iron Ingot (dump)', od: ['ingotIron'] },   // 0: the export has it, with its own name
      { id: 'modA:powder', m: 0, dn: 'Mod Powder', od: ['dustMod'] },   // 1
      { id: 'gregtech:gt.blockmachines', m: 50, dn: 'Basic Macerator' },   // 2: the GT catalyst
      { id: 'modA:pulverizer_block', m: 0, dn: 'Mod Pulverizer' },   // 3: the mod catalyst
      { id: 'modA:dust', m: 0, dn: 'Mod Dust' },   // 4
    ],
    fluids: [{ id: 'modOil', dn: 'Mod Oil', temp: 300, gas: false }],
    oreDict: [{ ore: 'dustMod', items: [1] }, { ore: 'ingotIron', items: [0] }],
    handlers: [
      { id: 'gregtech:gt.recipe.macerator', handler: 'gregtech.nei.GTRecipeHandler', mod: 'gregtech', dn: 'Pulverization', gtMap: 'gt.recipe.macerator', energy: 1, catalysts: [2], recipes: 1 },
      { id: 'minecraft:crafting', handler: 'net.minecraft.client.gui.GuiCrafting', mod: 'minecraft', dn: 'Crafting', energy: 0, catalysts: [], recipes: 1 },
      { id: 'moda:pulverizer', handler: 'moda.client.PulverizerHandler', mod: 'ModA', dn: 'Mod Pulverizer', energy: 2, catalysts: [3, 2], recipes: 3 },
      { id: 'modb:assembler', handler: 'modb.client.AssemblerHandler', mod: 'ModB', dn: 'Mod Assembler', energy: 1, catalysts: [], recipes: 1 },
    ],
    machines: [
      { item: 2, name: 'Basic Macerator', gtMte: 50, tier: 1, voltage: 32, amps: 1, kind: 'basic' },
      { item: 3, name: 'Mod Pulverizer', tier: 2, voltage: 64, amps: 1, kind: 'basic' },
    ],
    recipes: [
      { handler: 'gregtech:gt.recipe.macerator', in: [[0, 1]], out: [[1, 1]], fin: [], fout: [], eut: 8, dur: 100 },
      { handler: 'minecraft:crafting', in: [[1, 1]], out: [[4, 1]], fin: [], fout: [] },
      { handler: 'moda:pulverizer', in: [[0, 1]], out: [[1, 1]], fin: [], fout: [], eut: 8, dur: 100 },
      { handler: 'moda:pulverizer', in: [[1, 1]], out: [[4, 1]], fin: [['modOil', 100]], fout: [], eut: 20, dur: 50, sv: 3 },
      { handler: 'moda:pulverizer', in: [[4, 1]], out: [[0, 1]], fin: [], fout: [], eut: 5 },   // no duration known
      { handler: 'modb:assembler', in: [[1, 1]], out: [[3, 1]], fin: [], fout: [], eut: 4, dur: 20 },
      { handler: 'nope:missing', in: [], out: [[0, 1]], fin: [], fout: [] },   // no such handler
    ],
  };
}

/** An export directory with `dump` in its `nei/`. */
async function mergedDir(dump: NeiDumpSpec = sampleDumpSpec(), exportSpec: ExportSpec = smallExportSpec()): Promise<string> {
  const dir = await makeExport(join(await tmp(), 'exp'), exportSpec);
  await makeNeiDump(join(dir, 'nei'), dump);
  return dir;
}

const ofMod = (pack: Pack): Recipe[] => pack.recipes.filter((r) => r.source === 'mod');

describe('a dump merged into an export', () => {
  it('skips the handlers the export covers, in one warning, and adds the rest as processes', async () => {
    const pack = await loadPack(await mergedDir());
    expect(pack.maps.has('gregtech:gt.recipe.macerator')).toBe(false);
    expect(pack.maps.has('minecraft:crafting')).toBe(false);
    const skipped = warningsWith(pack, 'handler(s) the export already has');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain('gregtech:gt.recipe.macerator');
    expect(skipped[0]).toContain('minecraft:crafting');
    expect(pack.maps.get('moda:pulverizer')).toMatchObject({
      name: 'Mod Pulverizer', amps: 1, specialValue: 'none', aliases: [], energy: 2, recipeCount: 3,
      catalystItems: ['modA:pulverizer_block@0', 'gregtech:gt.blockmachines@50'],
    });
    expect(pack.maps.get('modb:assembler')).toMatchObject({ name: 'Mod Assembler', energy: 1, recipeCount: 1 });
    // the GT map stays as the export wrote it
    expect(pack.maps.get('gt.recipe.macerator')).toMatchObject({ name: 'Pulverization', amps: 1, recipeCount: 1 });
    expect(pack.maps.get('gt.recipe.macerator')!.energy).toBeUndefined();
  });

  it('adds the mod recipes after the export’s own, with the dump’s energy and rate', async () => {
    const before = await makePack(smallExportSpec());
    const pack = await loadPack(await mergedDir());
    expect(idsOf(pack).slice(0, before.recipes.length)).toEqual(idsOf(before));
    expect(pack.recipes.length).toBe(before.recipes.length + 4);

    const mod = ofMod(pack);
    expect(mod).toHaveLength(4);
    expect(new Set(mod.map((r) => r.maps.join(',')))).toEqual(new Set(['moda:pulverizer', 'modb:assembler']));
    expect(mod.every((r) => r.amps === 1)).toBe(true);

    const rf = mod.find((r) => r.specialValue === 3)!;
    expect(rf).toMatchObject({ source: 'mod', maps: ['moda:pulverizer'], euPerTick: 0, durationTicks: 50, amps: 1, specialValue: 3 });
    expect(rf.meta).toMatchObject({ energyUnit: 2, energyPerTick: 20 });
    expect(rf.inputs).toEqual([
      { slot: 0, consumed: true, chance: 1, options: [{ key: 'modA:powder@0', amount: 1 }] },
      { slot: 100, consumed: true, chance: 1, options: [{ key: 'fluid:modOil', amount: 100 }] },
    ]);
    expect(rf.outputs).toEqual([{ key: 'modA:dust@0', amount: 1, chance: 1 }]);

    // a handler that runs on EU has its eut as EU/t; one that does not is planned on none, with both raw values in meta
    const eu = mod.find((r) => r.maps[0] === 'modb:assembler')!;
    expect(eu).toMatchObject({ euPerTick: 4, durationTicks: 20 });
    expect(eu.meta).toMatchObject({ energyUnit: 1, energyPerTick: 4 });
    expect(rf.euPerTick).toBe(0);

    const unknown = mod.find((r) => r.flags.rateUnknown)!;
    expect(unknown).toMatchObject({ durationTicks: 0, euPerTick: 0 });
    expect(unknown.meta).toMatchObject({ energyUnit: 2, energyPerTick: 5 });

    // a recipe of a handler no line names is dropped with a warning
    expect(warningsWith(pack, 'nope:missing')).toHaveLength(1);
    expect(pack.maps.has('nope:missing')).toBe(false);
    expect(pack.recipeById.get(rf.id)).toBe(rf);
  });

  it('keys the dump’s items, fluids and ore names as the export’s loader does, and lets the export win', async () => {
    const pack = await loadPack(await mergedDir());
    expect(pack.items.get('modA:powder@0')).toEqual({ key: 'modA:powder@0', id: 'modA:powder', meta: 0, name: 'Mod Powder', oreDict: ['dustMod'] });
    expect(pack.items.get('modA:dust@0')!.name).toBe('Mod Dust');
    expect(pack.items.get('minecraft:iron_ingot@0')!.name).toBe('Iron Ingot');   // not 'Iron Ingot (dump)'
    expect(pack.items.get('gregtech:gt.blockmachines@50')!.name).toBe('Basic Macerator');
    expect(pack.fluids.get('fluid:modOil')).toEqual({ key: 'fluid:modOil', id: 'modOil', name: 'Mod Oil', temperature: 300, gas: false, molten: false });
    expect(pack.oreDict.get('dustMod')).toEqual(['modA:powder@0']);
    expect(pack.oreDict.get('ingotIron')).toEqual(['minecraft:iron_ingot@0']);
    expect(pack.nameOf('modA:powder@0')).toBe('Mod Powder');
    expect(pack.nameOf('fluid:modOil')).toBe('Mod Oil');
  });

  it('turns the catalysts into machines, joins the GregTech machine of the gtMte, and keys them by machine id', async () => {
    const pack = await loadPack(await mergedDir());
    expect(pack.machines.get('moda:modA:pulverizer_block@0')).toMatchObject({
      mteId: NO_MTE_ID, metaName: 'moda.client.PulverizerHandler', name: 'Mod Pulverizer', cls: '',
      itemKey: 'modA:pulverizer_block@0', kind: 'basic', tier: 2, voltage: 64, amps: 1, maps: ['moda:pulverizer'],
    });
    expect(pack.machines.get('moda:modA:pulverizer_block@0')!.placeholder).toBeUndefined();
    const gt = pack.machines.get('gt:50')!;
    expect(gt).toMatchObject({ name: 'Basic Macerator', cls: BASIC_MACHINE, tier: 1, kind: 'basic' });
    expect(gt.maps).toEqual(['gt.recipe.macerator', 'moda:pulverizer']);
    expect(pack.machineByMteId.get(50)).toBe(gt);
    expect(pack.machineByMteId.has(NO_MTE_ID)).toBe(false);
    expect(pack.machinesByMap.get('moda:pulverizer')).toEqual(['gt:50', 'moda:modA:pulverizer_block@0']);
    expect(pack.machinesByMap.get('modb:assembler')).toEqual(['modb:assembler']);
    expect([...pack.machines.keys()]).toEqual(['mc:furnace', 'mc:crafting_table', 'gt:50', 'moda:modA:pulverizer_block@0', 'modb:assembler']);
  });

  it('gives a handler with no catalyst a placeholder machine of its first output', async () => {
    const pack = await loadPack(await mergedDir());
    expect(pack.machines.get('modb:assembler')).toMatchObject({
      mteId: NO_MTE_ID, metaName: 'modb.client.AssemblerHandler', name: 'Mod Assembler', cls: 'pseudo',
      itemKey: 'modA:pulverizer_block@0', kind: 'other', maps: ['modb:assembler'], placeholder: true,
    });
  });

  it('indexes the new recipes for consumers, producers and machines by map', async () => {
    const pack = await loadPack(await mergedDir());
    const rf = ofMod(pack).find((r) => r.specialValue === 3)!;
    const at = (list: number[] | undefined): string[] => (list ?? []).map((i) => pack.recipes[i]!.id);
    expect(at(pack.producers.get('modA:dust@0'))).toContain(rf.id);
    expect(at(pack.consumers.get('modA:powder@0'))).toContain(rf.id);
    expect(at(pack.consumers.get('fluid:modOil'))).toContain(rf.id);
    expect(pack.machinesByMap.get('moda:pulverizer')).toContain('moda:modA:pulverizer_block@0');
  });

  it('gives the same recipe ids and machines on a second load', async () => {
    const dir = await mergedDir();
    const first = await loadPack(dir);
    const second = await loadPack(dir);
    expect(idsOf(second)).toEqual(idsOf(first));
    expect([...second.machines.keys()]).toEqual([...first.machines.keys()]);
    expect([...second.maps.keys()].sort()).toEqual([...first.maps.keys()].sort());
  });

  it('warns when the dump’s GregTech version is not the export’s', async () => {
    const pack = await loadPack(await mergedDir({ ...sampleDumpSpec(), manifest: { gtVersion: '5.09.54.999' } }));
    const warned = warningsWith(pack, '5.09.54.999');
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('5.09.54.183');
  });

  it('keeps a GT handler whose map the export lacks as a mod process of the handler’s id', async () => {
    const spec = smallExportSpec();
    spec.recipeMaps = [];
    spec.recipesGt = [];
    const pack = await loadPack(await mergedDir(sampleDumpSpec(), spec));
    expect(pack.maps.get('gregtech:gt.recipe.macerator')).toMatchObject({ name: 'Pulverization', energy: 1, recipeCount: 1 });
    expect(ofMod(pack)).toHaveLength(5);
    expect(warningsWith(pack, 'handler(s) the export already has')).toHaveLength(1);
  });
});

describe('a dump on its own', () => {
  async function loadDump(spec: NeiDumpSpec = sampleDumpSpec()): Promise<Pack> {
    return loadPack(await makeNeiDump(join(await tmp(), 'dump'), spec));
  }

  it('maps the manifest onto a pack manifest', async () => {
    const pack = await loadDump();
    expect(pack.manifest).toMatchObject({
      format: 'gtnh-planner-export/2', packVersion: 'nei:dump', exportId: 'dump', exporterVersion: '0.1.0',
      gtVersion: '5.09.54.183', mcVersion: '1.7.10', loader: 'nei-dump',
    });
    expect(pack.manifest.counts.handlers).toBe(4);
    expect(pack.worldgen).toEqual({ dimensions: [], veins: [], fluidSources: [], capabilities: [], byproducts: {} });
    expect(pack.materials.size).toBe(0);
    expect(pack.fluidContainers).toEqual([]);
    expect(pack.crops).toBeUndefined();
    expect(pack.warnings).toContain('handler modA:Broken failed to walk, it wrote no recipes');
  });

  it('puts GregTech’s handler on its GT map with source gt, and every other handler on its own id', async () => {
    const pack = await loadDump();
    expect(pack.maps.get('gt.recipe.macerator')).toMatchObject({ name: 'Pulverization', amps: 1, specialValue: 'none', aliases: [], recipeCount: 1 });
    expect(pack.maps.get('gt.recipe.macerator')!.energy).toBeUndefined();
    expect(pack.maps.has('gregtech:gt.recipe.macerator')).toBe(false);
    for (const id of ['crafting', 'furnace', 'assemblyline', 'minecraft:crafting', 'moda:pulverizer', 'modb:assembler']) {
      expect(pack.maps.has(id), id).toBe(true);
    }
    const gt = pack.recipes.filter((r) => r.source === 'gt');
    expect(gt).toHaveLength(1);
    expect(gt[0]).toMatchObject({ maps: ['gt.recipe.macerator'], euPerTick: 8, durationTicks: 100, amps: 1 });
    expect(gt[0]!.meta).toMatchObject({ energyUnit: 1, energyPerTick: 8 });
    expect(pack.maps.get('moda:pulverizer')).toMatchObject({ energy: 2, recipeCount: 3 });
    expect(ofMod(pack)).toHaveLength(5);   // the mod handlers, and vanilla crafting, which nothing covers here
    expect(warningsWith(pack, 'handler(s) the export already has')).toHaveLength(0);
  });

  it('makes the GregTech machine of a catalyst with a gtMte, mirrored by mteId', async () => {
    const pack = await loadDump();
    expect(pack.machines.get('gt:50')).toMatchObject({
      mteId: 50, name: 'Basic Macerator', cls: 'gregtech', itemKey: 'gregtech:gt.blockmachines@50',
      kind: 'basic', tier: 1, voltage: 32, amps: 1,
    });
    expect(pack.machines.get('gt:50')!.maps).toEqual(['gt.recipe.macerator', 'moda:pulverizer']);
    expect(pack.machineByMteId.get(50)).toBe(pack.machines.get('gt:50'));
    expect([...pack.machines.keys()]).toEqual(['mc:furnace', 'mc:crafting_table', 'gt:50', 'minecraft:crafting', 'moda:modA:pulverizer_block@0', 'modb:assembler']);
    expect(pack.machines.get('mc:crafting_table')!.maps).toEqual(['crafting']);
    expect(pack.machinesByMap.get('gt.recipe.macerator')).toEqual(['gt:50']);
  });

  it('reads items, fluids, ore names and the machine of every handler', async () => {
    const pack = await loadDump();
    expect([...pack.items.keys()]).toEqual(['minecraft:iron_ingot@0', 'modA:powder@0', 'gregtech:gt.blockmachines@50', 'modA:pulverizer_block@0', 'modA:dust@0']);
    expect(pack.fluids.size).toBe(1);
    expect(pack.oreDict.get('dustMod')).toEqual(['modA:powder@0']);
    expect(pack.recipes).toHaveLength(6);
    expect(pack.machines.get('minecraft:crafting')).toMatchObject({ placeholder: true, name: 'Crafting', itemKey: 'modA:dust@0' });
    expect(pack.machines.get('modb:assembler')).toMatchObject({ placeholder: true, itemKey: 'modA:pulverizer_block@0' });
  });

  it('falls back to a key of the handler id for a handler with no item output, with a warning', async () => {
    const spec = sampleDumpSpec();
    spec.handlers = [{ id: 'modc:heater', handler: 'modc.HeaterHandler', mod: 'ModC', dn: 'Fluid Heater', energy: 1, catalysts: [], recipes: 1 }];
    spec.machines = [];
    spec.recipes = [{ handler: 'modc:heater', in: [], out: [], fin: [['modOil', 100]], fout: [['modOil', 200]], eut: 1, dur: 10 }];
    const pack = await loadDump(spec);
    expect(pack.machines.get('modc:heater')).toMatchObject({ placeholder: true, kind: 'other', name: 'Fluid Heater', itemKey: 'modc:heater@0', maps: ['modc:heater'] });
    expect(warningsWith(pack, 'has no item output')).toHaveLength(1);
    expect(pack.recipes).toHaveLength(1);
  });

  it('reads a dump with no GregTech version as gtVersion unknown', async () => {
    const pack = await loadDump({ ...sampleDumpSpec(), manifest: { gtVersion: null } });
    expect(pack.manifest.gtVersion).toBe('unknown');
  });
});

describe('exports without a dump, and broken dumps', () => {
  it('loads an export with no nei/ exactly as before', async () => {
    const plain = await makePack(sampleExportSpec());
    const pack = await loadPack(await makeExport(join(await tmp(), 'plain'), sampleExportSpec()));
    expect(idsOf(pack)).toEqual(idsOf(plain));
    expect(pack.recipes.length).toBe(plain.recipes.length);
    expect([...pack.items.keys()]).toEqual([...plain.items.keys()]);
    expect([...pack.machines.keys()]).toEqual([...plain.machines.keys()]);
    expect(pack.warnings).toEqual(plain.warnings);
  });

  it('ignores a nei/ that is not a dump', async () => {
    const plain = await makePack(sampleExportSpec());
    const dir = await makeExport(join(await tmp(), 'stray'), sampleExportSpec());
    await mkdir(join(dir, 'nei'), { recursive: true });
    await writeJsonlGz(join(dir, 'nei', NEI_FILES.items), [{ i: 0, id: 'modA:powder', m: 0 }]);
    const pack = await loadPack(dir);
    expect(idsOf(pack)).toEqual(idsOf(plain));
    expect(pack.items.has('modA:powder@0')).toBe(false);
  });

  it('reports a broken dump with its file and line', async () => {
    const spec = sampleDumpSpec();
    spec.recipes = [...spec.recipes!, { handler: 'moda:pulverizer', in: [[99, 1]], out: [], fin: [], fout: [] }];
    await expect(loadPack(await makeNeiDump(join(await tmp(), 'bad-index'), spec)))
      .rejects.toMatchObject({ name: 'ExportFormatError', file: NEI_FILES.recipes, line: 8, message: expect.stringContaining('unknown item index 99') });

    const badId = sampleDumpSpec();
    badId.handlers = [{ id: 'nope', handler: 'x', mod: 'x', dn: null, energy: 0, catalysts: [], recipes: 0 }];
    await expect(loadPack(await makeNeiDump(join(await tmp(), 'bad-id'), badId)))
      .rejects.toMatchObject({ file: NEI_FILES.handlers, line: 1, message: expect.stringContaining('not a handler id') });

    const badEnergy = sampleDumpSpec();
    badEnergy.handlers = [{ id: 'moda:pulverizer', handler: 'x', mod: 'ModA', dn: null, energy: 7 as never, catalysts: [], recipes: 0 }];
    await expect(loadPack(await makeNeiDump(join(await tmp(), 'bad-energy'), badEnergy)))
      .rejects.toMatchObject({ file: NEI_FILES.handlers, line: 1, message: expect.stringContaining('not an EnergyUnit') });

    await expect(loadPack(await makeNeiDump(join(await tmp(), 'bad-count'), { ...sampleDumpSpec(), countOverrides: { recipes: 99 } })))
      .rejects.toThrow(/nei-recipes\.jsonl\.gz:0: has 7 lines, but the manifest says 99 lines/);
  });

  it('names the dump format it reads when a manifest is another one', async () => {
    const dir = await makeNeiDump(join(await tmp(), 'other-format'), { ...sampleDumpSpec(), manifest: { format: 'other/1' as never } });
    expect(await isNeiDumpDir(dir)).toBe(false);   // not a dump: loadPack would read it as an export
    await expect(readNeiDump(dir)).rejects.toThrow('format is "other/1", this loader reads gtnh-planner-nei/1');
  });
});
