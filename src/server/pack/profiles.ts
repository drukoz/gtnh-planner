// The mod profiles (multi-mod phase 2, task N3): the rates and the machine facts of mods the recipe export knows
// nothing about, written by the group as one small JSON file per mod in `data/mod-profiles/` (`modProfilesDir`) and
// applied to the pack as it loads (pack/load.ts) — no code per mod, and no release to change a number.
//
// A file `<ns>.json`, `ns` a lower-case name (`PROFILE_NS`), holds:
//
//     { "ns": "ic2",
//       "processes": { "<process id, e.g. ic2:macerator>": { "durationTicks": 300, "euPerTick": 2, "energy": 1 } },
//       "recipes":   { "<recipe id>": { "durationTicks": 200, "euPerTick": 4 } },
//       "machines":  { "<machine id>": { "tier": 1, "voltage": 32, "amps": 1, "kind": "basic" } } }
//
// `energy` is the numbered `ENERGY_UNIT` (0 none, 1 EU, 2 RF, 3 steam, 4 other); a GregTech process is always EU, so a
// GregTech map carries no `energy` of its own (shared/types/pack.ts). docs/mod-profiles.md is the group's guide.
//
// What applies (the rules of `applyProfiles`):
// - a recipe entry beats a process entry, files apply by ns and entries by key, a later one's field over an earlier one's;
// - only a recipe of source 'mod' takes a rate, plus a GregTech recipe whose `flags.rateUnknown` is set: a recipe whose
//   rate the export read from GregTech is left alone;
// - a duration the profile gives clears `flags.rateUnknown`;
// - a machine entry fills a fact the machine lacks and never overwrites one the export read from GregTech.
//
// The profiles change recipe rates, so the planner must not answer from what it kept of the pack before them:
// `applyProfiles` leaves their hash on `Pack.profilesHash`, `packCacheKey` puts it into the pack element of every plan
// cache key, and `Plan.profilesHash` carries it on into the layout key (see planner/plan-store.ts).

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TIER_NAMES } from '../../shared/gt/tiers.ts';
import {
  ENERGY_UNIT, type EnergyUnit, type MachineFacts, type MachineKind, type ModProfile, type Pack, type ProcessRate,
  type Recipe, type RecipeRate,
} from '../../shared/types/pack.ts';

export type { MachineFacts, ModProfile, ProcessRate, RecipeRate } from '../../shared/types/pack.ts';

/** What a profile file is called: `<ns>.json`. */
export const PROFILE_SUFFIX = '.json';
/** The ns a profile file may have: a lower-case mod namespace such as `ic2` or `thaumic_energistics`. */
export const PROFILE_NS = /^[a-z][a-z0-9_]*$/;

/**
 * A profile that cannot be used at all — a file the loader warns about and skips whole, a body the `PUT
 * /api/mod-profiles/:ns` route answers 400 for. A key the format has no place for is not this: it only warns.
 */
export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

type Warn = (message: string) => void;

const MAX_TICKS = 2_147_483_647;
const MAX_EU_PER_TICK = 1e12;
const MAX_AMPS = 1024;
const MAX_TIER = TIER_NAMES.length - 1;
const TOP_KEYS = ['ns', 'processes', 'recipes', 'machines'];
const PROCESS_KEYS = ['durationTicks', 'euPerTick', 'energy'];
const RECIPE_KEYS = ['durationTicks', 'euPerTick'];
const MACHINE_KEYS = ['tier', 'voltage', 'amps', 'kind'];
/** Every `MachineKind`, the order of the type in shared/types/pack.ts. */
const MACHINE_KINDS: readonly MachineKind[] = [
  'basic', 'multiblock', 'steam', 'generator', 'boiler', 'turbine', 'battery_buffer', 'transformer', 'cable',
  'fluid_pipe', 'item_pipe', 'hatch', 'casing', 'other',
];
const ENERGY_UNITS: readonly EnergyUnit[] = [
  ENERGY_UNIT.NONE, ENERGY_UNIT.EU, ENERGY_UNIT.RF, ENERGY_UNIT.STEAM, ENERGY_UNIT.OTHER,
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** A key of `entry` the format has no place for: it warns, and is left out of the profile. */
function warnUnknownKeys(entry: Record<string, unknown>, known: readonly string[], where: string, warn: Warn): void {
  for (const key of Object.keys(entry).sort()) {
    if (!known.includes(key)) warn(`${where} has no key ${JSON.stringify(key)} (known: ${known.join(', ')}); it is ignored`);
  }
}

/** A whole number field, `what` naming it in the message; undefined when the entry gives none. */
function intOf(entry: Record<string, unknown>, key: string, where: string, min: number, max: number, what: string): number | undefined {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ProfileError(`${where}: ${key} must be ${what} from ${min} to ${max}, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** A number field that may have fractions, such as the RF per tick of a mod process. */
function numberOf(entry: Record<string, unknown>, key: string, where: string, min: number, max: number, what: string): number | undefined {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ProfileError(`${where}: ${key} must be ${what} from ${min} to ${max}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function ticksOf(entry: Record<string, unknown>, where: string): number | undefined {
  return intOf(entry, 'durationTicks', where, 1, MAX_TICKS, 'a whole number of ticks');
}

function energyOf(entry: Record<string, unknown>, where: string): EnergyUnit | undefined {
  const value = entry.energy;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !ENERGY_UNITS.includes(value as EnergyUnit)) {
    throw new ProfileError(`${where}: energy must be 0 none, 1 EU, 2 RF, 3 steam or 4 other, got ${JSON.stringify(value)}`);
  }
  return value as EnergyUnit;
}

function checkProcessRate(entry: Record<string, unknown>, where: string, warn: Warn): ProcessRate {
  warnUnknownKeys(entry, PROCESS_KEYS, where, warn);
  const rate: ProcessRate = {};
  const ticks = ticksOf(entry, where);
  const eu = numberOf(entry, 'euPerTick', where, 0, MAX_EU_PER_TICK, 'a number of energy per tick');
  const energy = energyOf(entry, where);
  if (ticks !== undefined) rate.durationTicks = ticks;
  if (eu !== undefined) rate.euPerTick = eu;
  if (energy !== undefined) rate.energy = energy;
  return rate;
}

function checkRecipeRate(entry: Record<string, unknown>, where: string, warn: Warn): RecipeRate {
  warnUnknownKeys(entry, RECIPE_KEYS, where, warn);
  const rate: RecipeRate = {};
  const ticks = ticksOf(entry, where);
  const eu = numberOf(entry, 'euPerTick', where, 0, MAX_EU_PER_TICK, 'a number of energy per tick');
  if (ticks !== undefined) rate.durationTicks = ticks;
  if (eu !== undefined) rate.euPerTick = eu;
  return rate;
}

function checkMachineFacts(entry: Record<string, unknown>, where: string, warn: Warn): MachineFacts {
  warnUnknownKeys(entry, MACHINE_KEYS, where, warn);
  const facts: MachineFacts = {};
  const tier = intOf(entry, 'tier', where, 0, MAX_TIER, `a whole voltage tier from 0 to ${MAX_TIER}`);
  const voltage = intOf(entry, 'voltage', where, 1, MAX_TICKS, 'a whole voltage of 1 at least');
  const amps = intOf(entry, 'amps', where, 1, MAX_AMPS, `a whole number of amps from 1 to ${MAX_AMPS}`);
  const kind = entry.kind;
  if (kind !== undefined && (typeof kind !== 'string' || !MACHINE_KINDS.includes(kind as MachineKind))) {
    throw new ProfileError(`${where}: kind must be one of ${MACHINE_KINDS.join(', ')}, got ${JSON.stringify(kind)}`);
  }
  if (tier !== undefined) facts.tier = tier;
  if (voltage !== undefined) facts.voltage = voltage;
  if (amps !== undefined) facts.amps = amps;
  if (kind !== undefined) facts.kind = kind as MachineKind;
  return facts;
}

/** A section of the file: an object of entries, each checked, the entries in key order so a re-run is the same. */
function checkSection<T>(
  file: Record<string, unknown>, name: string, known: string, ns: string,
  check: (entry: Record<string, unknown>, where: string, warn: Warn) => T,
  warn: Warn,
): Record<string, T> | undefined {
  const section = file[name];
  if (section === undefined) return undefined;
  const at = (key: string): string => `mod profile ${ns}: ${name}["${key}"]`;
  if (!isObject(section)) throw new ProfileError(`mod profile ${ns}: "${name}" must be an object of ${known}`);
  const out: Record<string, T> = {};
  for (const key of Object.keys(section).sort()) {
    const entry = section[key];
    if (!isObject(entry)) throw new ProfileError(`${at(key)} must be an object of ${known}`);
    out[key] = check(entry, at(key), warn);
  }
  return out;
}

/**
 * The body of a profile file of namespace `ns` as a `ModProfile`, checked by hand (no schema dependency):
 * - a file that cannot be used at all throws `ProfileError` — not an object, an `ns` that is not this file's, a section
 *   that is not an object, an entry that is not one, a field of the wrong kind or out of range;
 * - a key the format has no place for warns and is dropped, from the file down to the entry.
 *
 * The result holds only what the format names, in key order, so its hash (`modProfileHash`) says the facts and nothing
 * of how they were written.
 */
export function checkProfile(ns: string, value: unknown, warn: Warn = () => {}): ModProfile {
  if (!isObject(value)) throw new ProfileError(`mod profile ${ns}: the file must hold a JSON object`);
  warnUnknownKeys(value, TOP_KEYS, `mod profile ${ns}`, warn);
  if (value.ns !== ns) {
    throw new ProfileError(`mod profile ${ns}: "ns" must name the file, ${JSON.stringify(ns)}, got ${JSON.stringify(value.ns)}`);
  }
  const profile: ModProfile = { ns };
  const processes = checkSection(value, 'processes', 'process ids', ns, checkProcessRate, warn);
  const recipes = checkSection(value, 'recipes', 'recipe ids', ns, checkRecipeRate, warn);
  const machines = checkSection(value, 'machines', 'machine ids', ns, checkMachineFacts, warn);
  if (processes !== undefined) profile.processes = processes;
  if (recipes !== undefined) profile.recipes = recipes;
  if (machines !== undefined) profile.machines = machines;
  return profile;
}

/**
 * Every profile file of `dir` (`modProfilesDir`), by ns: a file whose name is not `<ns>.json`, one that is not valid
 * JSON, and one `checkProfile` refuses each warn and are skipped whole; anything else they say — a key the format has
 * no place for, an entry of a name this pack does not have — warns too. No folder at all is no profiles: the profile
 * folder is optional.
 */
export async function readProfiles(dir: string, warn: Warn = () => {}): Promise<ModProfile[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const profiles: ModProfile[] = [];
  for (const name of names) {
    if (!name.endsWith(PROFILE_SUFFIX)) continue;
    const ns = name.slice(0, -PROFILE_SUFFIX.length);
    if (!PROFILE_NS.test(ns)) {
      warn(`mod profile file ${JSON.stringify(name)}: the name must be <ns>.json with <ns> ${PROFILE_NS}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as unknown;
    } catch (err) {
      warn(`mod profile ${ns}: ${messageOf(err)}; the file is ignored`);
      continue;
    }
    try {
      profiles.push(checkProfile(ns, parsed, warn));
    } catch (err) {
      if (err instanceof ProfileError) {
        warn(`${messageOf(err)}; the file is ignored`);
        continue;
      }
      throw err;
    }
  }
  return profiles.sort(byNs);
}

function byNs(a: ModProfile, b: ModProfile): number {
  return a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0;
}

/** An override, with the ns of the file that last named it (so a warning can point at the group's file). */
interface Over<T> { ns: string; value: T }

/** `src`'s entries over `into`, field by field, in key order: a later file's field over an earlier one's. */
function fill<T extends object>(into: Map<string, Over<T>>, src: Record<string, T> | undefined, ns: string): void {
  if (src === undefined) return;
  for (const key of Object.keys(src).sort()) {
    const entry = src[key] as T;
    const prior = into.get(key);
    // a section written later in the same run wins field by field; the first file that named the key keeps its place
    if (prior === undefined) into.set(key, { ns, value: { ...entry } });
    else prior.value = { ...prior.value, ...entry };
  }
}

/**
 * A recipe a profile may give a rate: one an NEI dump of another mod contributed, and a GregTech one whose rate no
 * source named. A GregTech recipe whose rate the export read is GregTech's own answer and stays as it is.
 */
function rateEditable(r: Recipe): boolean {
  return r.source === 'mod' || r.flags.rateUnknown === true;
}

/**
 * What `r` runs on: what the profile's process entry says, what the NEI loader left on the recipe, what the process
 * says, and — for a GregTech recipe, whose every process runs on EU and whose maps therefore name no energy — EU.
 */
function energyOfRecipe(pack: Pack, r: Recipe, fromProfile: EnergyUnit | undefined): EnergyUnit {
  if (fromProfile !== undefined) return fromProfile;
  const meta = r.meta.energyUnit;
  if (typeof meta === 'number' && ENERGY_UNITS.includes(meta as EnergyUnit)) return meta as EnergyUnit;
  const energy = pack.maps.get(r.maps[0] ?? '')?.energy;
  if (energy !== undefined) return energy;
  return r.source === 'gt' || r.source === 'assemblyline' ? ENERGY_UNIT.EU : ENERGY_UNIT.NONE;
}

/**
 * The rate of `r` as the profile gives it. As `nei.ts` reads a dump: a process of another mod is not planned on EU, so
 * only a process that runs on EU has its value as the recipe's `euPerTick`; the value the group wrote always stays in
 * `meta.energyPerTick`. A duration the profile names is a duration known, so `flags.rateUnknown` goes. When
 * `namesEnergy` the profile's process entry also said what the process runs on, which is the pack's answer from now on
 * and replaces what the NEI loader left on the recipe.
 */
function setRate(r: Recipe, rate: RecipeRate, energy: EnergyUnit, namesEnergy: boolean): void {
  if (rate.durationTicks !== undefined) {
    r.durationTicks = rate.durationTicks;
    delete r.flags.rateUnknown;
  }
  if (rate.euPerTick !== undefined) {
    r.euPerTick = energy === ENERGY_UNIT.EU ? rate.euPerTick : 0;
    r.meta.energyPerTick = rate.euPerTick;
  }
  if (namesEnergy) r.meta.energyUnit = energy;
}

/** Every recipe of each process a profile names, in one scan of the pack's recipes. */
function recipesOfMaps(pack: Pack, maps: ReadonlyMap<string, unknown>): Map<string, Recipe[]> {
  const found = new Map<string, Recipe[]>();
  for (const r of pack.recipes) {
    for (const map of r.maps) {
      if (!maps.has(map)) continue;
      const list = found.get(map);
      if (list === undefined) found.set(map, [r]);
      else list.push(r);
    }
  }
  return found;
}

function applyProcesses(pack: Pack, processes: ReadonlyMap<string, Over<ProcessRate>>, warn: Warn): void {
  const recipesOf = recipesOfMaps(pack, processes);
  for (const [id, over] of processes) {
    const info = pack.maps.get(id);
    if (info === undefined) {
      warn(`mod profile ${over.ns}: processes ${JSON.stringify(id)} names no process of this pack; it is ignored`);
      continue;
    }
    const rate = over.value;
    // what the process runs on is a fact of the process, so the profile's `energy` is the pack's answer from now on
    if (rate.energy !== undefined && info.energy !== rate.energy) info.energy = rate.energy;
    if ((recipesOf.get(id) ?? []).length === 0) {
      warn(`mod profile ${over.ns}: processes ${JSON.stringify(id)} runs no recipe of this pack`);
    }
    for (const r of recipesOf.get(id) ?? []) {
      if (rateEditable(r)) setRate(r, rate, energyOfRecipe(pack, r, rate.energy), rate.energy !== undefined);
    }
  }
}

function applyRecipes(pack: Pack, recipes: ReadonlyMap<string, Over<RecipeRate>>, warn: Warn): void {
  for (const [id, over] of recipes) {
    const r = pack.recipeById.get(id);
    if (r === undefined) {
      warn(`mod profile ${over.ns}: recipes ${JSON.stringify(id)} names no recipe of this pack; it is ignored`);
      continue;
    }
    if (!rateEditable(r)) {
      warn(`mod profile ${over.ns}: recipes ${JSON.stringify(id)} is a ${r.source} recipe whose rate the export read; it is left as it is`);
      continue;
    }
    // applied after every process entry, so a recipe's own numbers beat its process's; a recipe entry names no energy,
    // the process entry's `energy` (already on the map) is what the recipe runs on
    setRate(r, over.value, energyOfRecipe(pack, r, pack.maps.get(r.maps[0] ?? '')?.energy), false);
  }
}

function applyMachines(pack: Pack, machines: ReadonlyMap<string, Over<MachineFacts>>, warn: Warn): void {
  for (const [id, over] of machines) {
    const m = pack.machines.get(id);
    if (m === undefined) {
      warn(`mod profile ${over.ns}: machines ${JSON.stringify(id)} names no machine of this pack; it is ignored`);
      continue;
    }
    const facts = over.value;
    // only what the machine lacks: a tier, voltage, amps or kind the export read from GregTech is its answer
    if (facts.tier !== undefined && m.tier === undefined) m.tier = facts.tier;
    if (facts.voltage !== undefined && m.voltage === undefined) m.voltage = facts.voltage;
    if (facts.amps !== undefined && m.amps === undefined) m.amps = facts.amps;
    if (facts.kind !== undefined && (m.kind as MachineKind | undefined) === undefined) m.kind = facts.kind;
  }
}

/**
 * The profiles applied to `pack`, in order: files by ns, entries by key, a recipe entry beating a process entry
 * (everything of a process first, then the recipes' own numbers). What cannot apply warns: a process, recipe or machine
 * the pack does not have, and a GregTech recipe whose rate the export read.
 *
 * The hash of what was applied (`modProfileHash`) goes on `pack.profilesHash`, and so on every plan of the pack
 * (`plan.ts`), because the rates a profile fills change what a line needs: it is the pack element of their cache keys
 * (`packCacheKey`), which is how the planner's disk cache (planner/plan-store.ts) comes to miss. It is also what is
 * returned; `''` and no field at all when there was nothing to apply.
 */
export function applyProfiles(pack: Pack, profiles: readonly ModProfile[], warn: Warn = () => {}): string {
  if (profiles.length === 0) return '';
  const processes = new Map<string, Over<ProcessRate>>();
  const recipes = new Map<string, Over<RecipeRate>>();
  const machines = new Map<string, Over<MachineFacts>>();
  for (const profile of [...profiles].sort(byNs)) {
    fill(processes, profile.processes, profile.ns);
    fill(recipes, profile.recipes, profile.ns);
    fill(machines, profile.machines, profile.ns);
  }
  applyProcesses(pack, processes, warn);
  applyRecipes(pack, recipes, warn);
  applyMachines(pack, machines, warn);
  const hash = modProfileHash(profiles);
  pack.profilesHash = hash;
  return hash;
}

/** The entries of a section, by key, each with only the keys the format names and in a fixed order. */
function entriesOf(section: Record<string, object> | undefined, keys: readonly string[]): Array<[string, Record<string, unknown>]> {
  if (section === undefined) return [];
  return Object.keys(section).sort().map((key) => {
    const entry = section[key] as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of keys) if (entry[k] !== undefined) out[k] = entry[k];
    return [key, out];
  });
}

/**
 * The hash of the profiles as facts: by ns, every section's entries by key, every entry's fields in the order of the
 * format. The same numbers say the same hash however the files were written, and one tick changed says another.
 */
export function modProfileHash(profiles: readonly ModProfile[]): string {
  const shape = [...profiles].sort(byNs).map((p) => ({
    ns: p.ns,
    processes: entriesOf(p.processes, PROCESS_KEYS),
    recipes: entriesOf(p.recipes, RECIPE_KEYS),
    machines: entriesOf(p.machines, MACHINE_KEYS),
  }));
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 16);
}

/**
 * The pack's element of a plan cache key (planner/plan.ts's `planCacheKey`, whose first part this is): the export id,
 * and when the pack was loaded with mod profiles their hash, so a profile edit misses every plan, good list and
 * finished layout kept of that export (planner/plan-store.ts).
 */
export function packCacheKey(exportId: string, profilesHash: string | undefined): string {
  return profilesHash === undefined ? exportId : `${exportId}+p${profilesHash}`;
}

/** The pack's, as `packCacheKey` wants it. */
export function packCacheKeyOf(pack: Pack): string {
  return packCacheKey(pack.manifest.exportId, pack.profilesHash);
}

/**
 * `profile` as `<dir>/<ns>.json`, the folder made when it is missing: written to a temporary file next to it, which is
 * then renamed over the file, so a crash leaves the profile the group had, never half of a new one (`saveConfig`'s way).
 */
export async function writeProfile(dir: string, ns: string, profile: ModProfile): Promise<void> {
  const file = join(dir, `${ns}${PROFILE_SUFFIX}`);
  const temp = join(dir, `.${ns}${PROFILE_SUFFIX}.${process.pid}.${Date.now()}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(temp, `${JSON.stringify(profile, null, 2)}\n`);
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}
