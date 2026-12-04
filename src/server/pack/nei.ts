// The NEI recipe dump loader (architecture §6.3 entry 56, task N2; the wire format in nei-format.ts): the recipes,
// processes and machines of every mod that shows them in NEI, read from a dump the Java dumper (task N1) wrote in a
// copy of the user's client. `loadPack` (load.ts) uses it two ways:
//
// - merged into a server export, from `<export dir>/nei/` (`NEI_SUBDIR`, `mergeNeiDump`), so every mod's recipes can be
//   searched and planned beside GregTech's;
// - as a pack of its own (`buildNeiPack`), for a dump of a GTNH version the server exporter does not match.
//
// The rules, in the order the loader applies them:
// - Items, fluids and the ore dictionary join the pack under the keys the export's own loader gives the same lines
//   (`ItemRefs` and `toItem`/`toFluid` from load.ts), so one item is one key in both. A dump's item indices are its own:
//   they are resolved with a fresh `ItemRefs` over the dump's items, and an item the pack already has keeps the pack's
//   entry, as does an ore name the pack already lists.
// - Merge mode skips a handler whose recipes the pack already has: GregTech's handler for a map of the pack
//   (`normalizeMapId(gtMap)` in `pack.maps`) and vanilla's four handlers, whose overlay ids NEI gives
//   (`VANILLA_COVERED_HANDLERS`); the recipes of a skipped handler are dropped and one warning names them all.
//   Standalone mode skips nothing.
// - Every kept handler is one process (`RecipeMapInfo`) under its own id, with the handler's name, 1 A, no special
//   value, no aliases and its `energy`. In standalone mode GregTech's handler is the GT map `normalizeMapId(gtMap)`
//   instead and its recipes have source 'gt'.
// - Machines (step 4 of task N2): a catalyst with `gtMte` is (or joins) the GT machine `gt:<gtMte>`, any other catalyst
//   is the machine `<handler ns>:<item key>`, and a handler with no catalyst gets one placeholder machine
//   `<ns>:<local>`. Every machine gets the handler's map; new machines join `pack.machines` in `compareMachineId`
//   order and a GT machine is mirrored in `machineByMteId` like the export's own.
// - Recipes (step 5) go through the same slot helpers as a GT line (`recipes.ts`), so a dump's chances, alternatives and
//   fluids behave exactly like an export's. EU/t is the dump's `eut` only for a handler that runs on EU; the raw
//   `eut`/`energy` stay in `meta.energyPerTick`/`meta.energyUnit`, and a recipe with no `dur` has 0 ticks and
//   `flags.rateUnknown`.
// - Structural damage (bad gzip, bad JSON, a line count that differs from the manifest, an index that points nowhere, a
//   handler id that is not `<ns>:<local>`, an energy unit outside 0..4) fails with the file and line through
//   `ExportFormatError`; everything recoverable becomes a pack warning.
//
// The pack's derived recipes, materials, worldgen and structures are the export's alone: a standalone dump has none of
// them, and a merged dump adds no derived recipe (its handlers are not GT maps the derivations read).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  compareMachineId, gtMachineId, isId, localOf, makeId, nsOf, NO_MTE_ID, type MachineId,
} from '../../shared/ids.ts';
import { fluidKey, itemKey, type FluidKey, type ItemKey } from '../../shared/keys.ts';
import {
  ENERGY_UNIT, type Fluid, type Item, type Machine, type MachineKind, type Pack, type PackManifest,
  type Recipe, type RecipeMapInfo, type RecipeSource,
} from '../../shared/types/pack.ts';
import { EXPORT_FORMAT, type FluidLine, type ItemLine, type OreDictLine } from './format.ts';
import { buildIndices, buildMachinesByMap } from './indices.ts';
import { PSEUDO_MACHINE_ENTRIES } from './machines.ts';
import { normalizeMapId } from './map-aliases.ts';
import {
  ExportFormatError, isMissing, isPlainObject, ItemRefs, messageOf, readJsonl, toFluid, toItem, PSEUDO_MAPS,
} from './load.ts';
import {
  NEI_DUMP_FORMAT, NEI_FILES, NEI_SUBDIR, type NeiFileKey, type NeiHandlerLine, type NeiLineTypes,
  type NeiMachineLine, type NeiManifest, type NeiRecipeLine,
} from './nei-format.ts';
import { recipeId } from './recipe-id.ts';
import { fluidOptions, ingredients, itemOptions, itemProducts, products, FLUID_SLOT_BASE, RecipeCollector } from './recipes.ts';
import { circuitStandIns } from './stand-ins.ts';

/** The `MachineKind` values a dump's `kind` may name (the union of shared/types/pack.ts, kept in step with it). */
const MACHINE_KINDS: ReadonlySet<string> = new Set<MachineKind>([
  'basic', 'multiblock', 'steam', 'generator', 'boiler', 'turbine', 'battery_buffer', 'transformer',
  'cable', 'fluid_pipe', 'item_pipe', 'hatch', 'casing', 'other',
]);
/** The energy units `NeiHandlerLine.energy` may name (`ENERGY_UNIT`, 0..4). */
const ENERGY_UNITS: ReadonlySet<number> = new Set<number>(Object.values(ENERGY_UNIT));
/**
 * The handlers of vanilla recipes, whose overlay ids NEI gives (`IRecipeHandler.getOverlayId` of NEI's own handlers:
 * `GuiCrafting` 'crafting', its 2×2 grid 'crafting2x2', `GuiFurnace` 'smelting', its fuel 'fuel') and whose mod id is
 * 'minecraft'. An export always has these recipes (its crafting and furnace lists), so a dump merged into one adds
 * nothing for them.
 */
const VANILLA_COVERED_HANDLERS: readonly string[] = Object.freeze(['minecraft:crafting', 'minecraft:crafting2x2', 'minecraft:smelting', 'minecraft:fuel']);
/** `Machine.cls` of a machine a dump describes, which names no class: GregTech's, or nothing for a mod's. */
const GT_CLS = 'gregtech';
/** `PackManifest.packVersion` and `loader` of a pack built from a dump on its own. */
const DUMP_PACK_PREFIX = 'nei:';
const DUMP_LOADER = 'nei-dump';
/** `Machine.metaName` of a GT machine a dump names, whose GT metaName the dump does not carry. */
function dumpMetaName(mteId: number, name: string): string {
  return name === '' ? `mte.${mteId}` : name;
}

/** The six files of a dump, read and validated, with the manifest that counts them. */
export interface NeiDump {
  readonly manifest: NeiManifest;
  readonly items: ItemLine[];
  readonly fluids: FluidLine[];
  readonly oreDict: OreDictLine[];
  readonly handlers: NeiHandlerLine[];
  readonly machines: NeiMachineLine[];
  readonly recipes: NeiRecipeLine[];
}

/** `mergeNeiDump` merges a dump into an existing pack; `buildNeiPack` reads one as a pack of its own. */
type DumpMode = 'merge' | 'standalone';

/** What a dump's handler line became: its process id, the source of its recipes, and whether it is used at all. */
interface HandlerPlan {
  readonly line: NeiHandlerLine;
  readonly mapId: string;
  readonly source: RecipeSource;
  readonly kept: boolean;
}

/** `true` when `dir` holds a dump: a `manifest.json` whose format is `NEI_DUMP_FORMAT`. Never throws. */
export async function isNeiDumpDir(dir: string): Promise<boolean> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dir, NEI_FILES.manifest), 'utf8'));
    return isPlainObject(value) && value.format === NEI_DUMP_FORMAT;
  } catch {
    return false;
  }
}

function checkNeiManifestValue(value: unknown): NeiManifest {
  const file = NEI_FILES.manifest;
  const fail = (reason: string) => new ExportFormatError(file, 0, reason);
  if (!isPlainObject(value)) throw fail('expected a JSON object');
  if (value.format !== NEI_DUMP_FORMAT) throw fail(`format is ${JSON.stringify(value.format)}, this loader reads ${NEI_DUMP_FORMAT}`);
  for (const field of ['dumpId', 'dumpedAt', 'dumperVersion', 'mcVersion'] as const) {
    if (typeof value[field] !== 'string') throw fail(`${field} is not a string`);
  }
  if (typeof value.gtVersion !== 'string' && value.gtVersion !== null) throw fail('gtVersion is not a string or null');
  if (!isPlainObject(value.mods)) throw fail('mods is not an object');
  const counts = value.counts;
  if (!isPlainObject(counts) || !Object.values(counts).every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) {
    throw fail('counts is not an object of line counts');
  }
  if (!Array.isArray(value.warnings) || !value.warnings.every((w) => typeof w === 'string')) throw fail('warnings is not an array of strings');
  return value as unknown as NeiManifest;
}

async function readNeiManifest(dir: string): Promise<NeiManifest> {
  const file = NEI_FILES.manifest;
  let text: string;
  try {
    text = await readFile(join(dir, file), 'utf8');
  } catch (err) {
    throw new ExportFormatError(file, 0, isMissing(err) ? `missing, ${dir} is not a dump directory` : `unreadable: ${messageOf(err)}`, { cause: err });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new ExportFormatError(file, 0, `invalid JSON: ${messageOf(err)}`);
  }
  return checkNeiManifestValue(value);
}

/**
 * One dump file: every line a JSON object, its count checked against the manifest. A file the manifest counts as 0
 * lines may be absent (a dump of a pack with no fluids writes none); every other missing or unreadable file fails.
 */
async function readNeiFile<K extends NeiFileKey>(dir: string, key: K, manifest: NeiManifest): Promise<NeiLineTypes[K][]> {
  const file = NEI_FILES[key];
  const expected = manifest.counts[key];
  const lines: NeiLineTypes[K][] = [];
  let count = 0;
  try {
    for await (const { line, value } of readJsonl(join(dir, file))) {
      if (!isPlainObject(value)) throw new ExportFormatError(file, line, 'expected a JSON object');
      lines.push(value as unknown as NeiLineTypes[K]);
      count = line;
    }
  } catch (err) {
    if (err instanceof ExportFormatError) throw err;
    if (isMissing(err) && expected === 0) return [];
    throw new ExportFormatError(file, 0, `unreadable: ${messageOf(err)}`, { cause: err });
  }
  if (expected !== undefined && count !== expected) {
    throw new ExportFormatError(file, 0, `has ${count} lines, but the manifest says ${expected} lines`);
  }
  return lines;
}

/** Throws for an item index the dump's items do not have. */
function checkItemIndex(nItems: number, i: number, file: string, line: number): void {
  if (!Number.isInteger(i) || i < 0 || i >= nItems) {
    throw new ExportFormatError(file, line, `unknown item index ${i}, the dump has ${nItems} item lines`);
  }
}

/** Every item index a line's item slots name, slot arrays and their alternatives included. */
function slotIndices(slots: readonly unknown[] | undefined, alts: readonly unknown[] | undefined): number[] {
  const indices: number[] = [];
  const push = (slot: unknown): void => {
    if (Array.isArray(slot) && typeof slot[0] === 'number') indices.push(slot[0]);
  };
  for (const slot of slots ?? []) push(slot);
  for (const alt of alts ?? []) for (const slot of (alt as readonly unknown[] | null) ?? []) push(slot);
  return indices;
}

/**
 * The dump in `dir`: its manifest and its six files, with every item index of every file checked against its items.
 * Throws `ExportFormatError` with the file and line for structural damage.
 */
export async function readNeiDump(dir: string): Promise<NeiDump> {
  const manifest = await readNeiManifest(dir);
  const items = await readNeiFile(dir, 'items', manifest);
  const fluids = await readNeiFile(dir, 'fluids', manifest);
  const oreDict = await readNeiFile(dir, 'oreDict', manifest);
  const handlers = await readNeiFile(dir, 'handlers', manifest);
  const machines = await readNeiFile(dir, 'machines', manifest);
  const recipes = await readNeiFile(dir, 'recipes', manifest);

  // item lines: `i` is the line position, exactly as an export's (ItemRefs enforces both, and names an id that is missing)
  const refs = new ItemRefs(() => {});
  for (const [n, line] of items.entries()) {
    try {
      refs.add(line);
    } catch (err) {
      throw new ExportFormatError(NEI_FILES.items, n + 1, messageOf(err), { cause: err });
    }
  }
  const nItems = items.length;
  for (const [n, line] of handlers.entries()) {
    for (const i of line.catalysts) checkItemIndex(nItems, i, NEI_FILES.handlers, n + 1);
  }
  for (const [n, line] of machines.entries()) checkItemIndex(nItems, line.item, NEI_FILES.machines, n + 1);
  for (const [n, line] of recipes.entries()) {
    for (const i of [...slotIndices(line.in, line.inAlt), ...slotIndices(line.out, undefined)]) checkItemIndex(nItems, i, NEI_FILES.recipes, n + 1);
  }
  return { manifest, items, fluids, oreDict, handlers, machines, recipes };
}

/** `PackManifest` of a pack that is one dump (`packVersion` 'nei:<dumpId>', the export format a `Pack` names). */
function toDumpManifest(m: NeiManifest): PackManifest {
  return {
    format: EXPORT_FORMAT, exportId: m.dumpId, exporterVersion: m.dumperVersion, exportedAt: m.dumpedAt,
    packVersion: `${DUMP_PACK_PREFIX}${m.dumpId}`, gtVersion: m.gtVersion ?? 'unknown', mcVersion: m.mcVersion, loader: DUMP_LOADER,
    mods: { ...m.mods },
    counts: Object.fromEntries(Object.entries(m.counts).filter((e): e is [string, number] => e[1] !== undefined)),
    warnings: [...m.warnings],
  };
}

/** An empty pack for a dump of its own: no worldgen, materials, structures, fluid containers, and the pseudo maps and machines. */
function newDumpPack(m: NeiManifest): Pack {
  const items = new Map<ItemKey, Item>();
  const fluids = new Map<FluidKey, Fluid>();
  const pack: Pack = {
    manifest: toDumpManifest(m),
    items, fluids, oreDict: new Map(), maps: new Map(), recipes: [], recipeById: new Map(),
    producers: new Map(), consumers: new Map(), machines: new Map(), machinesByMap: new Map(),
    machineByMteId: new Map(), materials: new Map(),
    worldgen: { dimensions: [], veins: [], fluidSources: [], capabilities: [], byproducts: {} },
    nameOf: (key) => items.get(key)?.name ?? fluids.get(key)?.name ?? key,
    fluidContainers: [], warnings: [...m.warnings],
  };
  for (const pseudo of PSEUDO_MAPS) pack.maps.set(pseudo.id, { ...pseudo, aliases: [] });
  for (const pseudo of PSEUDO_MACHINE_ENTRIES) {
    const machine = { ...pseudo, maps: [...pseudo.maps] };
    pack.machines.set(machine.id, machine);
    pack.machineByMteId.set(machine.mteId, machine);
  }
  return pack;
}

/** Puts `machine` into `pack.machines`, keeping the map's order `compareMachineId` gives (export order, then insert). */
function addMachine(pack: Pack, machine: Machine): void {
  const entries = [...pack.machines, [machine.id, machine] as const].sort((a, b) => compareMachineId(a[0], b[0]));
  pack.machines.clear();
  for (const [id, m] of entries) pack.machines.set(id, m);
}

/** The map a kept handler contributes: its name, 1 A, no special value, no aliases, and its energy unit. */
function toNeiMapInfo(id: string, line: NeiHandlerLine, catalysts: ItemKey[], gt: boolean): RecipeMapInfo {
  const info: RecipeMapInfo = { id, name: line.dn ?? id, amps: 1, specialValue: 'none', aliases: [], catalystItems: [...new Set(catalysts)], recipeCount: 0 };
  if (!gt) info.energy = line.energy;
  return info;
}

/** `mapId` into the machine's maps, once. */
function addMachineMap(machine: Machine, mapId: string): void {
  if (!machine.maps.includes(mapId)) machine.maps.push(mapId);
}

/**
 * The machine of a catalyst that is a GregTech machine block: `gt:<gtMte>`, made from the dump's line when the pack has
 * no such machine yet and joined into the existing one when it has (the export's GT machine of that MTE id in merge
 * mode, one another handler made in a standalone dump).
 */
function gtCatalystMachine(pack: Pack, mteId: number, line: NeiMachineLine, key: ItemKey, mapId: string): MachineId {
  const id = gtMachineId(mteId);
  const existing = pack.machines.get(id);
  if (existing !== undefined) {
    addMachineMap(existing, mapId);
    return id;
  }
  const machine: Machine = {
    id, mteId, metaName: dumpMetaName(mteId, line.name), name: line.name || `GregTech machine ${mteId}`,
    cls: GT_CLS, itemKey: key, kind: line.kind ?? 'basic', maps: [mapId],
  };
  if (line.tier != null) machine.tier = line.tier;
  if (line.voltage != null) machine.voltage = line.voltage;
  if (line.amps != null) machine.amps = line.amps;
  addMachine(pack, machine);
  pack.machineByMteId.set(mteId, machine);
  return id;
}

/**
 * The machine of a catalyst that is no GregTech machine block: `<handler ns>:<item key>`, one machine per item variant
 * (a mod machine block of two metas is two machines), shared by every handler of that mod that lists the same item
 * (architecture §6.3 entry 55). A dump names no Java class, so its `cls` is empty and no layout rule of GregTech's
 * reads it as a GT machine.
 */
function itemCatalystMachine(pack: Pack, handler: NeiHandlerLine, line: NeiMachineLine | undefined, key: ItemKey, mapId: string): MachineId {
  const id = makeId(nsOf(handler.id), key);
  const existing = pack.machines.get(id);
  if (existing !== undefined) {
    addMachineMap(existing, mapId);
    return id;
  }
  const machine: Machine = {
    id, mteId: NO_MTE_ID, metaName: handler.handler, name: line?.name || handler.dn || key,
    cls: '', itemKey: key, kind: line?.kind ?? 'basic', maps: [mapId],
  };
  if (line?.tier != null) machine.tier = line.tier;
  if (line?.voltage != null) machine.voltage = line.voltage;
  if (line?.amps != null) machine.amps = line.amps;
  addMachine(pack, machine);
  return id;
}

/**
 * The placeholder machine of a handler that names no machine: `<ns>:<local>`, `placeholder: true`, kind 'other', the
 * handler's name, and the first item output of its first recipe as the item that stands for it.
 */
function placeholderMachine(pack: Pack, line: NeiHandlerLine, mapId: string, firstOutput: ItemKey | undefined, warn: (message: string) => void, n: number): MachineId {
  const id = makeId(nsOf(line.id), localOf(line.id));
  const existing = pack.machines.get(id);
  if (existing !== undefined) {
    addMachineMap(existing, mapId);
    return id;
  }
  const key = firstOutput ?? itemKey(line.id, 0);
  if (firstOutput === undefined) {
    warn(`${NEI_FILES.handlers}:${n}: handler ${line.id} has no item output, its placeholder machine ${id} stands for ${key}`);
  }
  const machine: Machine = {
    id, mteId: NO_MTE_ID, metaName: line.handler, name: line.dn ?? id, cls: 'pseudo',
    itemKey: key, kind: 'other', maps: [mapId], placeholder: true,
  };
  addMachine(pack, machine);
  return id;
}

/** The recipe of a kept handler, through the same slot helpers as a GT line (recipes.ts). */
function neiRecipe(line: NeiRecipeLine, plan: HandlerPlan, items: ItemRefs, standIns: ReadonlyMap<ItemKey, readonly ItemKey[]>): Recipe {
  const { energy } = plan.line;
  const meta: Recipe['meta'] = { energyUnit: energy };
  if (line.eut !== undefined) meta.energyPerTick = line.eut;
  const flags: Recipe['flags'] = {};
  if (line.dur === undefined) flags.rateUnknown = true;
  const content = {
    source: plan.source, maps: [plan.mapId],
    inputs: [
      ...ingredients(line.in, line.inAlt, 0, itemOptions(items, standIns)),
      ...ingredients(line.fin, undefined, FLUID_SLOT_BASE, fluidOptions),
    ],
    outputs: [...itemProducts(line.out, items), ...products(line.fout, ([name]) => fluidKey(name))],
    // a process of another mod is not planned on EU, so only an EU handler's eut is its EU/t; the raw values stay in meta
    euPerTick: energy === ENERGY_UNIT.EU ? line.eut ?? 0 : 0,
    durationTicks: line.dur ?? 0, amps: 1, specialValue: line.sv ?? 0, meta, flags,
  };
  return { id: recipeId(content), ...content };
}

/**
 * Everything of the dump `dump` that joins `pack`: its items, fluids and ore names, its handlers as processes, their
 * catalysts as machines and their recipes. `mode` is 'merge' for a dump inside an export and 'standalone' for a dump
 * that is the whole pack; merge mode leaves a handler the pack covers alone and lists the skipped ones in one warning.
 */
function applyDump(pack: Pack, dump: NeiDump, mode: DumpMode): void {
  const warn = (message: string): void => {
    (pack.warnings ??= []).push(message);
  };
  const { manifest, items: itemLines, fluids: fluidLines, oreDict, handlers, machines, recipes } = dump;

  if (mode === 'merge' && manifest.gtVersion !== null && manifest.gtVersion !== pack.manifest.gtVersion) {
    warn(`${NEI_SUBDIR}/${NEI_FILES.manifest}: the dump's GregTech version ${manifest.gtVersion} differs from the export's ${pack.manifest.gtVersion}, its recipes load as the export's`);
  }

  // items, fluids and ore names, under the keys the export's loader gives the same lines
  const items = new ItemRefs(warn);
  const seen = new Set<ItemKey>();
  for (const [n, line] of itemLines.entries()) {
    const key = items.add(line);
    if (key === null) continue;   // a wildcard is never an Item
    if (seen.has(key)) warn(`${NEI_FILES.items}:${n + 1}: duplicate item key ${key} ignored, the first line wins`);
    seen.add(key);
    if (pack.items.has(key)) continue;   // the pack's own entry wins
    pack.items.set(key, toItem(line, key));
  }
  for (const [n, line] of fluidLines.entries()) {
    if (typeof line.id !== 'string' || line.id === '') throw new ExportFormatError(NEI_FILES.fluids, n + 1, 'fluid line has no id');
    const key = fluidKey(line.id);
    if (pack.fluids.has(key)) continue;
    pack.fluids.set(key, toFluid(line));
  }
  for (const line of oreDict) {
    if (pack.oreDict.has(line.ore)) continue;   // the pack's own list wins
    const keys = [...new Set(line.items.flatMap((i) => items.optionsAt(i)))];
    if (keys.length > 0) pack.oreDict.set(line.ore, keys);
  }

  // GTNH's circuit stand-ins, over the items of the pack as it now stands (the dump's included)
  const standIns = new Map<ItemKey, ItemKey[]>();
  for (const [key, members] of circuitStandIns(pack.items.values(), pack.oreDict)) standIns.set(key, members);

  const machineOfItem = new Map<number, NeiMachineLine>();
  for (const [n, line] of machines.entries()) {
    if (typeof line.name !== 'string') throw new ExportFormatError(NEI_FILES.machines, n + 1, 'machine line has no name');
    if (line.kind !== undefined && !MACHINE_KINDS.has(line.kind)) {
      throw new ExportFormatError(NEI_FILES.machines, n + 1, `kind is not a machine kind: ${JSON.stringify(line.kind)}`);
    }
    if (line.gtMte !== undefined && (!Number.isSafeInteger(line.gtMte) || line.gtMte < 0)) {
      throw new ExportFormatError(NEI_FILES.machines, n + 1, `a GT mteId is a non-negative integer, got ${line.gtMte}`);
    }
    if (!machineOfItem.has(line.item)) machineOfItem.set(line.item, line);
  }

  // the first item output of each handler, for the placeholder machine of a handler that names no machine
  const firstOutput = new Map<string, ItemKey>();
  for (const line of recipes) {
    if (firstOutput.has(line.handler)) continue;
    const product = itemProducts(line.out, items)[0];
    if (product !== undefined) firstOutput.set(line.handler, product.key as ItemKey);
  }

  // handlers: which count, which process they are, which machines run them
  const plans = new Map<string, HandlerPlan>();
  const createdMaps = new Set<string>();
  const skipped: string[] = [];
  for (const [n, line] of handlers.entries()) {
    if (!isId(line.id)) throw new ExportFormatError(NEI_FILES.handlers, n + 1, `not a handler id, expected <ns>:<local>: ${JSON.stringify(line.id)}`);
    if (plans.has(line.id)) throw new ExportFormatError(NEI_FILES.handlers, n + 1, `handler ${line.id} appears twice`);
    if (!ENERGY_UNITS.has(line.energy)) {
      throw new ExportFormatError(NEI_FILES.handlers, n + 1, `energy ${JSON.stringify(line.energy)} is not an EnergyUnit (0 none, 1 EU, 2 RF, 3 steam, 4 other)`);
    }
    const gtMap = typeof line.gtMap === 'string' ? normalizeMapId(line.gtMap) : undefined;
    if (mode === 'merge' && (gtMap !== undefined ? pack.maps.has(gtMap) : VANILLA_COVERED_HANDLERS.includes(line.id))) {
      skipped.push(line.id);
      plans.set(line.id, { line, mapId: gtMap ?? line.id, source: 'mod', kept: false });
      continue;
    }
    // a dump that is the whole pack puts GregTech's recipes on their GT map, so they read as GT's;
    // merged into an export a GT handler's map is one the export lacks, and that map is a mod's process
    const gt = mode === 'standalone' && gtMap !== undefined;
    const mapId = gt ? (gtMap as string) : line.id;
    const catalysts = line.catalysts.flatMap((i) => items.optionsAt(i));
    let map = pack.maps.get(mapId);
    if (map === undefined) {
      map = toNeiMapInfo(mapId, line, catalysts, gt);
      pack.maps.set(mapId, map);
      createdMaps.add(mapId);
    } else if (createdMaps.has(mapId)) {
      map.catalystItems = [...new Set([...(map.catalystItems ?? []), ...catalysts])];
    }
    const plan: HandlerPlan = { line, mapId, source: gt ? 'gt' : 'mod', kept: true };
    plans.set(line.id, plan);
    for (const i of line.catalysts) {
      const machineLine = machineOfItem.get(i);
      const key = items.optionsAt(i)[0] as ItemKey;
      if (machineLine?.gtMte !== undefined) {
        gtCatalystMachine(pack, machineLine.gtMte, machineLine, key, mapId);
      } else {
        itemCatalystMachine(pack, line, machineLine, key, mapId);
      }
    }
    if (line.catalysts.length === 0) {
      placeholderMachine(pack, line, mapId, firstOutput.get(line.id), warn, n + 1);
    }
  }
  if (skipped.length > 0) {
    warn(`${NEI_FILES.handlers}: skipped ${skipped.length} handler(s) the export already has: ${skipped.join(', ')}`);
  }

  // recipes, through the collector the pack's own recipes go through, so a recipe one handler shares with an export's
  // map gains that map and keeps one id
  const collector = new RecipeCollector();
  for (const recipe of pack.recipes) collector.add(recipe);
  const addedPerMap = new Map<string, number>();
  for (const [n, line] of recipes.entries()) {
    const plan = plans.get(line.handler);
    if (plan === undefined) {
      warn(`${NEI_FILES.recipes}:${n + 1}: recipe of unknown handler ${JSON.stringify(line.handler)} ignored`);
      continue;
    }
    if (!plan.kept) continue;
    collector.add(neiRecipe(line, plan, items, standIns));
    addedPerMap.set(plan.mapId, (addedPerMap.get(plan.mapId) ?? 0) + 1);
  }
  for (const [mapId, count] of addedPerMap) {
    const map = pack.maps.get(mapId);
    if (map !== undefined && createdMaps.has(mapId)) map.recipeCount = (map.recipeCount ?? 0) + count;
  }

  pack.recipes = collector.list();
  pack.recipeById.clear();
  for (const recipe of pack.recipes) pack.recipeById.set(recipe.id, recipe);
  const { producers, consumers } = buildIndices(pack.recipes);
  pack.producers = producers;
  pack.consumers = consumers;
  pack.machinesByMap = buildMachinesByMap(pack.machines);
}

/**
 * Merges the dump in `neiDir` (an export's `nei/`) into the loaded `pack`: its items, fluids, ore names, processes,
 * machines and recipes join it, and the pack's indices are rebuilt over them. The export's own entries always win, so
 * every item, map, machine and recipe id the export alone gives stays as it is; a dump never replaces one.
 */
export async function mergeNeiDump(pack: Pack, neiDir: string): Promise<void> {
  applyDump(pack, await readNeiDump(neiDir), 'merge');
}

/**
 * The pack of a dump that stands on its own (a dump of a GTNH version the server exporter does not match): the dump's
 * items, fluids, ore names, processes, machines and recipes, GregTech's handler on its GT map with source 'gt', the
 * pseudo maps and machines, and nothing else — no worldgen, materials, structures, fluid containers or derived recipes.
 */
export async function buildNeiPack(dir: string): Promise<Pack> {
  const dump = await readNeiDump(dir);
  const pack = newDumpPack(dump.manifest);
  applyDump(pack, dump, 'standalone');
  return pack;
}
