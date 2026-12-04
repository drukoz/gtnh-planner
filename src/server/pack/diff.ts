// What changed between two loaded packs (Task V3, `npm run pack:diff`): the mods, recipe maps, per-map recipe counts,
// machines and item count a pack update or a new mod brought. Pure — over the two in-memory packs, reading nothing from
// disk — so the CLI and the tests share one implementation. Every list is sorted, so the same two packs give the same
// diff in the same order (determinism, CLAUDE.md "Conventions"): mods, maps and map ids by a locale-independent string
// order, machines by `compareMachineId`, and the maps whose recipe count changed by the size of the change, biggest
// first, then by id.

import { compareMachineId, type MachineId } from '../../shared/ids.ts';
import type { Pack } from '../../shared/types/pack.ts';
import { tableItemCount } from './crops.ts';

/** A value that has one in each pack: `from` is the old pack's, `to` the new pack's. */
export interface FieldChange<T> { from: T; to: T }
/** A mod in both packs with a different version. */
export interface ModChange { id: string; from: string; to: string }
/**
 * A recipe map in both packs whose recipe count changed: `from`/`to` are the map's `RecipeMapInfo.recipeCount` (a map
 * without one counts as 0), `delta = to - from` (positive = the update added recipes to the map).
 */
export interface MapRecipeCountChange { id: string; from: number; to: number; delta: number }

/**
 * What `b` (the new pack) changed against `a` (the old pack). Each list is sorted and, for the machine lists, in
 * `compareMachineId` order; the map recipe-count list is by the size of the change (biggest first), then by id.
 */
export interface PackDiff {
  /** GTNH's pack version (`manifest.packVersion`). */
  packVersion: FieldChange<string>;
  /** GregTech's version (`manifest.gtVersion`). */
  gtVersion: FieldChange<string>;
  /** The item-table item count (`tableItemCount`, crop items excluded), as pack:info reports it. */
  items: FieldChange<number>;
  /** Mod ids that only `b` lists, by id. */
  modsAdded: string[];
  /** Mod ids that only `a` lists, by id. */
  modsRemoved: string[];
  /** Mod ids in both with a different version, by id. */
  modsChanged: ModChange[];
  /** Recipe map ids that only `b` has, by id. */
  mapsAdded: string[];
  /** Recipe map ids that only `a` has, by id. */
  mapsRemoved: string[];
  /** Recipe maps in both whose recipe count changed, biggest change first then by id. */
  mapsRecipeCountChanged: MapRecipeCountChange[];
  /** Machine ids that only `b` has, in `compareMachineId` order. */
  machinesAdded: MachineId[];
  /** Machine ids that only `a` has, in `compareMachineId` order. */
  machinesRemoved: MachineId[];
}

/** Locale-independent string order, so the order never depends on the runtime's collation. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A map's recipe count; a pseudo map (the crafting table, the pumps) has none and counts as 0. */
function recipeCount(pack: Pack, id: string): number {
  return pack.maps.get(id)?.recipeCount ?? 0;
}

/** The keys of `m` in string order. */
function sortedKeys(m: ReadonlyMap<string, unknown>): string[] {
  return [...m.keys()].sort(compareStrings);
}

/** The machine ids in `a` but not `b`, and in `b` but not `a`, each in `compareMachineId` order. */
function machineChanges(a: Pack, b: Pack): { added: MachineId[]; removed: MachineId[] } {
  const added: MachineId[] = [];
  const removed: MachineId[] = [];
  for (const id of a.machines.keys()) if (!b.machines.has(id)) removed.push(id);
  for (const id of b.machines.keys()) if (!a.machines.has(id)) added.push(id);
  return { added: added.sort(compareMachineId), removed: removed.sort(compareMachineId) };
}

/** The mod ids in `b` but not `a`, in `a` but not `b`, and in both with a different version, each by id. */
function modChanges(a: Pack, b: Pack): { added: string[]; removed: string[]; changed: ModChange[] } {
  const ma = a.manifest.mods;
  const mb = b.manifest.mods;
  const added: string[] = [];
  const removed: string[] = [];
  const changed: ModChange[] = [];
  for (const id of Object.keys(ma)) {
    const from = ma[id];
    const to = mb[id];
    if (to === undefined) removed.push(id);
    else if (to !== from) changed.push({ id, from: from as string, to });
  }
  for (const id of Object.keys(mb)) if (ma[id] === undefined) added.push(id);
  const byId = (x: { id: string }, y: { id: string }) => compareStrings(x.id, y.id);
  return { added: added.sort(compareStrings), removed: removed.sort(compareStrings), changed: changed.sort(byId) };
}

/** Recipe maps in `b` but not `a`, in `a` but not `b`, and in both whose recipe count changed (biggest change first). */
function mapChanges(a: Pack, b: Pack): { added: string[]; removed: string[]; recipeCountChanged: MapRecipeCountChange[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const recipeCountChanged: MapRecipeCountChange[] = [];
  for (const id of sortedKeys(a.maps)) {
    if (!b.maps.has(id)) { removed.push(id); continue; }
    const from = recipeCount(a, id);
    const to = recipeCount(b, id);
    if (from !== to) recipeCountChanged.push({ id, from, to, delta: to - from });
  }
  for (const id of sortedKeys(b.maps)) if (!a.maps.has(id)) added.push(id);
  recipeCountChanged.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || compareStrings(x.id, y.id));
  return { added, removed, recipeCountChanged };
}

/**
 * What the new pack `b` changed against the old pack `a`: pack and GregTech versions, item count, mods added, removed
 * and changed, recipe maps added and removed, maps whose recipe count changed, and machines added and removed.
 */
export function diffPacks(a: Pack, b: Pack): PackDiff {
  const mods = modChanges(a, b);
  const maps = mapChanges(a, b);
  const machines = machineChanges(a, b);
  return {
    packVersion: { from: a.manifest.packVersion, to: b.manifest.packVersion },
    gtVersion: { from: a.manifest.gtVersion, to: b.manifest.gtVersion },
    items: { from: tableItemCount(a.items), to: tableItemCount(b.items) },
    modsAdded: mods.added,
    modsRemoved: mods.removed,
    modsChanged: mods.changed,
    mapsAdded: maps.added,
    mapsRemoved: maps.removed,
    mapsRecipeCountChanged: maps.recipeCountChanged,
    machinesAdded: machines.added,
    machinesRemoved: machines.removed,
  };
}
