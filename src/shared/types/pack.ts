// The loaded pack: architecture §6.2, with the conventions of §11.4 as comments and the battery data of §11.5.
// Fields after an "optional addition" comment extend §6.2 without renaming or reshaping it.
// Pure TypeScript shared by server and browser: nothing from node:* may be imported here.

import type { ExportHatchKind } from '../gt/hatch-kinds.ts';
import type { FluidKey, ItemKey, StuffKey } from '../keys.ts';
import type { MachineId } from '../ids.ts';
import type { FarmRecipeMeta, TgsMode } from './farm.ts';

/** The ore-processing forms an ore material can list in `GtMaterial.parts`. */
export type OrePart = 'ore' | 'rawOre' | 'crushed' | 'dust' | 'ingot' | 'gem';

export interface PackManifest {
  format: 'gtnh-planner-export/1' | 'gtnh-planner-export/2'; exportId: string; exporterVersion: string; exportedAt: string; packVersion: string; gtVersion: string; mods: Record<string, string>; counts: Record<string, number>;
  // optional addition (/2): the Minecraft version and loader the export came from; a /1 manifest loads with the
  // loader's synthesis, mcVersion '1.7.10' and loader 'unknown'
  mcVersion?: string; loader?: string;
  // optional additions: the exporter's own report
  nameFailures?: number; nameFailureSamples?: string[]; sectionMillis?: Record<string, number>;
  failedSections?: string[]; skippedSections?: string[]; warnings?: string[];
  // optional addition (export checks V2b): the GregTech version the exporter jar was built against; the export checks
  // warn when it differs from gtVersion, because the exporter reads the sections that changed with GregTech
  builtAgainstGt?: string;
}
/** `gt.amount` is in M units (3628800 = one dust or ingot). */
export interface Item {
  key: ItemKey; id: string; meta: number; nbt?: string; name: string; oreDict: string[]; gt?: { prefix: string; material: string; amount: number /* in M units */ };
  // optional addition (§11.5): only for IC2 electric items (batteries, tools) with a capacity
  electric?: { maxCharge: number; tier: number; canProvideEnergy: boolean };
  // optional addition (add-on 17): an item that only the crop table names (a drop, soil or seed the item table lacks)
  /**
   * Never in the ore dictionary or a wildcard's options, listed in search only when a recipe makes it, and left out of
   * the item counts a summary reports (`tableItemCount`).
   */
  cropOnly?: true;
}
export interface Fluid { key: FluidKey; id: string; name: string; temperature: number; gas: boolean; molten: boolean }
/** `slot` counts item inputs from 0 and fluid inputs from 100. */
export interface Ingredient { options: Array<{ key: StuffKey; amount: number }>; consumed: boolean; chance: number /* 0..1, probability consumed */ ; slot: number }
export interface Product { key: StuffKey; amount: number; chance: number /* 0..1 */ }
// optional addition (multi-mod phase 2, the NEI recipes): the energy a process of another mod runs on; a GregTech
// process is always EU, so no GT field carries it
/** How a mod process is powered: 0 none, 1 EU, 2 RF, 3 steam (litres), 4 other (mana, essentia, LP...). */
export const ENERGY_UNIT = { NONE: 0, EU: 1, RF: 2, STEAM: 3, OTHER: 4 } as const;
export type EnergyUnit = (typeof ENERGY_UNIT)[keyof typeof ENERGY_UNIT];
/**
 * Where the loader took the recipe: GregTech's recipe maps, the assembly line, the crafting list, the furnace list, a
 * recipe the loader itself made, or a recipe an NEI dump of another mod contributed (nei-format.ts).
 */
export type RecipeSource = 'gt' | 'mod' | 'assemblyline' | 'crafting' | 'furnace' | 'derived';
/**
 * `id` is the content hash of the "v1" canonical form (recipe-id.ts). Crafting recipes have euPerTick 0,
 * durationTicks 0 and amps 0; vanilla furnace recipes have durationTicks 200; electric furnace and microwave
 * recipes derived from the furnace list have source 'derived'. Disabled GT recipes are dropped at load; fake
 * ones are kept with `flags.fake`.
 */
export interface Recipe {
  id: string; source: RecipeSource; maps: string[]; inputs: Ingredient[]; outputs: Product[];
  euPerTick: number; durationTicks: number; amps: number; specialValue: number;
  meta: {
    coilHeat?: number; cleanroom?: boolean; lowGravity?: boolean; circuit?: number;
    // optional addition (fix spec R2, architecture §11.31): what the loader made a supply recipe (server/pack/supply.ts)
    /**
     * A recipe that makes a free input for a running line: `rock-breaker` (a rock breaker's display-only recipe made real,
     * source 'derived'), `pump` (water or lava on the pseudo map `pump`, source 'derived') or `compressor` (fills an
     * empty cell with air; the export's own recipe, its id unchanged).
     */
    supply?: 'rock-breaker' | 'pump' | 'compressor';
    // optional addition (add-on 17): on a `gt.recipe.treefarm` row, the Tree Growth Simulator mode of each item output
    /** `tgsModes[k]` is the mode whose tool makes `outputs[k]`: the mode of the output's slot in the export (farm.ts). */
    tgsModes?: TgsMode[];
    // optional addition (add-on 17): on a synthetic farm recipe, which the planner makes per line (never the loader)
    /** The farm it runs on and what it plants and wears (farm.ts); a recipe with it runs only on `machines`, at `tier`. */
    farm?: FarmRecipeMeta;
    // optional addition (plan 12, controller ruling 214 (a)): what the loader made a bench variant (server/pack/bench-tools.ts)
    /**
     * The id of the crafting-table recipe this one is the GGFab single-use variant of: its tool slots are consumed inputs
     * of the single-use tools, one a craft, so GT++'s Auto Workbench, the only machine that runs it, keeps crafting.
     */
    benchVariantOf?: string;
    [k: string]: unknown;
  };
  flags: {
    hidden?: boolean; recycling?: boolean; dynamicMap?: 'overwrite' | 'fallback' | 'modify'; shaped?: boolean; opaque?: boolean;
    // optional addition: GT mFakeRecipe, display only (the machine runs its own code)
    fake?: boolean;
    // optional addition (multi-mod phase 2, the NEI recipes): a recipe whose duration no source names
    /**
     * A recipe whose duration nobody knows (an NEI handler that stores none): `durationTicks` is 0, and a mod profile
     * (task N3) can fill it.
     */
    rateUnknown?: boolean;
  };
  category?: string;
}
export interface RecipeMapInfo {
  id: string; name: string; amps: number; dynamic?: 'overwrite' | 'fallback' | 'modify'; specialValue: 'heat' | 'fusion' | 'fuel' | 'tier' | 'none'; aliases: string[];
  // optional additions
  categories?: string[]; catalystItems?: ItemKey[]; recipeCount?: number;
  // optional addition (multi-mod phase 2, the NEI recipes): set only on a process an NEI handler contributed
  /** What the process runs on (EnergyUnit); absent for a GregTech map, which is always EU. */
  energy?: EnergyUnit;
}
export type MachineKind = 'basic' | 'multiblock' | 'steam' | 'generator' | 'boiler' | 'turbine' | 'battery_buffer' | 'transformer' | 'cable' | 'fluid_pipe' | 'item_pipe' | 'hatch' | 'casing' | 'other';
// optional additions (multi-mod phase 2, the mod profiles, task N3): the shape of a `data/mod-profiles/<ns>.json` file,
// which the group writes and server/pack/profiles.ts checks and applies; docs/mod-profiles.md is the guide.
/**
 * What a profile says of a process: the ticks one run takes, the energy it takes a tick, and what it runs on. A process
 * entry gives the numbers to every recipe of that process that takes a rate at all; a recipe entry beats it.
 */
export interface ProcessRate { durationTicks?: number; euPerTick?: number; energy?: EnergyUnit }
/** What a profile says of one recipe, by id: its ticks and its energy per tick, over what its process says. */
export interface RecipeRate { durationTicks?: number; euPerTick?: number }
/**
 * What a profile says of one machine. Only a fact the machine lacks is used: what the export read from GregTech stands.
 * `kind` fills a machine that names none, which an export never leaves one to do.
 */
export interface MachineFacts { tier?: number; voltage?: number; amps?: number; kind?: MachineKind }
/** One profile file: its ns, and its entries by process id, recipe id and machine id. */
export interface ModProfile {
  ns: string;
  processes?: Record<string, ProcessRate>;
  recipes?: Record<string, RecipeRate>;
  machines?: Record<string, MachineFacts>;
}
export interface BlockRef { id: string; meta: number; mteId?: number }                 // registry name + meta (+ GT tile id)
/**
 * One element of a structure (exporter 0.6.0+, architecture §11.49): a shape character of GT's definition, the hatch
 * kinds GT's own check took on it, its cells.
 */
export interface StructureElement { ch?: string; hatches: ExportHatchKind[]; cells: Array<[number, number, number]> }
export interface StructureInfo {
  size: [number, number, number]; controller: [number, number, number]; blocks: Array<{ pos: [number, number, number]; block: BlockRef }>; air: Array<[number, number, number]>;
  // optional addition: a block lay on the boundary of the exporter's scan box, so the structure may be incomplete
  truncated?: boolean;
  // optional addition (add-on 20): GT's own hatch rules; absent from older exports and for multiblocks the exporter
  // could not probe
  elements?: StructureElement[];
}
/** A singleblock's `amps` is its mAmperage (thermal centrifuge 2, arc furnace 3, mass fabricator 8). */
export interface Machine {
  /** This machine's identity: `gt:<mteId>` for a GT machine, `mc:*` for a pseudo one (ids.ts). */
  id: MachineId;
  mteId: number; metaName: string; name: string; cls: string; itemKey: ItemKey; kind: MachineKind;
  tier?: number; voltage?: number; amps?: number; maps: string[];
  cable?: { voltage: number; amps: number; lossPerBlock: number; insulated: boolean; material: string };
  fluidPipe?: { litresPerSecond: number; material: string };
  itemPipe?: { stacksPerSecond: number; material: string };
  batterySlots?: number; steamPerSecondMax?: number; turbineEfficiency?: number;
  structure?: StructureInfo; perfectOC?: boolean; heatOC?: boolean;
  // optional addition (add-on 20): a GT basic machine's (MTEBasicMachine: kinds basic and steam) item input slots
  // (mInputSlotCount) and output slots (mOutputItems.length), exporter 0.6.0+; no other machine and no older export
  // has them
  itemInSlots?: number; itemOutSlots?: number;
  // optional addition (multi-mod phase 2, the NEI recipes): only for a machine the loader made up
  /**
   * A machine the loader made for an NEI handler that names no machine (nei-format.ts): it runs the handler's recipes
   * in the planner, and there is nothing to build or place.
   */
  placeholder?: true;
}
/**
 * `name` is GT's mName, or for a BartWorks/GT++ ore material its internal name (prefixed `bw:`/`gtpp:` only when it
 * collides). Material names are the same strings in Item.gt.material, OreVein.materials, Capability.yields and
 * Worldgen.byproducts.
 */
export interface GtMaterial {
  name: string; rgba: [number, number, number, number]; iconSet: string; oreByproducts: string[];
  // optional additions: ore-material data
  key?: string /* "gt:Iron" */; family?: 'gt' | 'bw' | 'gtpp'; displayName?: string;
  parts?: Partial<Record<OrePart, ItemKey>>; oreMultiplier?: number; byproductMultiplier?: number;
}
// Dimension keys are GT ore-gen names (e.g. "overworld", "nether", "theend", "endasteroid", "moon", "ross128b", "iojupiter"),
// because vein allow-lists use names (materials-availability.md). One Minecraft dim id can host two keys (DIM 1: theend + endasteroid).
// §11.4: key = the GT ore-gen name in lower case without whitespace; extra keys `endasteroid` (kind 'region', the id of
// The End) and `station:<planet>` (kind 'station', id null); a dimension missing from the tier table gets defaultTier 14.
export interface DimensionInfo { key: string; id: number | null; name: string; mod: string; kind: 'dimension' | 'planet' | 'moon' | 'asteroids' | 'station' | 'region'; rocketTier?: number; defaultTier: number /* voltage tier at which progression assumes access (hand-maintained table, quest-book evidence) */ }
/** Small ores are veins of kind 'small' with weight = amount per chunk and size = density = 0. */
export interface OreVein { name: string; dims: string[]; materials: { primary: string; secondary: string; between: string; sporadic: string }; weight: number; minY: number; maxY: number; size: number; density: number; kind: 'vein' | 'small' }
/** `dims: []` = needs no dimension. */
export interface FluidSource { fluid: FluidKey; dims: string[]; kind: 'underground' | 'air_intake' | 'gas_siphon' | 'space_pump' | 'pump'; minTier: number }
/**
 * Keys: `void_miner:<dim key>`, `deep_dark_void_miner`, `space_elevator_mining`, `space_elevator_mining_mk2`,
 * `space_elevator_mining_mk3`, `low_gravity`. A capability without `dim` needs no dimension.
 */
export interface Capability { key: string /* e.g. "void_miner:moon", "space_elevator_mining", "deep_dark_void_miner" */; name: string; minTier: number; dim?: string; yields: string[] /* material names */ }
export interface Worldgen { dimensions: DimensionInfo[]; veins: OreVein[]; fluidSources: FluidSource[]; capabilities: Capability[]; byproducts: Record<string /*material*/, string[]> }
export interface SearchHit { key: StuffKey; name: string; kind: 'item' | 'fluid'; produced: boolean }
/**
 * A CropsNH crop card from the export's crop table (exporter 0.5.0, self-contained from 0.5.1; farms.md §2.2–§2.3):
 * `growthDuration` in growth points; `dropChance` the drop rounds a harvest rolls before seed stats and the harvester's
 * bonus, each round giving drop j with its `chance`; `likedBiomes` Forge biome dictionary tags; `requirements` the simple
 * class names of its growth requirements (sub-soil, light, machine only); `minSeedBedTier` the Industrial Farm's lowest
 * Seed Bed, −1 for any. Keys of drops, soils and seed are items of the pack; those the item table lacks are crop items
 * (`Item.cropOnly`).
 */
export interface CropCard {
  id: string; name: string; tier: number; growthDuration: number; dropChance: number;
  /**
   * `chance` is CropsNH's chance / 10000 as exported, never clamped: usually 0..1, but above 1 for Water Lily (8 for its
   * lily pads, 2 for its pink dye). A Crop Manager caps it at 1 (`TileEntityCropSticks.harvest` counts at most one success
   * per drop round); the Industrial Farm uses it uncapped. The farm model clamps it per farm type.
   */
  drops: Array<{ key: StuffKey; chance: number; stackSize: number }>;
  likedBiomes: string[]; soils: StuffKey[]; requirements: string[] /* empty = none */; seed: StuffKey | null; minSeedBedTier: number;
}
/**
 * `machines` also holds the pseudo machines `mc:crafting_table` (map 'crafting') and `mc:furnace` (map 'furnace'), not
 * `mc:hand`; `machinesByMap` includes them and the 'assemblyline' pseudo map.
 */
export interface Pack {
  manifest: PackManifest;
  items: Map<ItemKey, Item>; fluids: Map<FluidKey, Fluid>; oreDict: Map<string, ItemKey[]>;
  maps: Map<string, RecipeMapInfo>; recipes: Recipe[]; recipeById: Map<string, Recipe>;
  producers: Map<StuffKey, number[]>; consumers: Map<StuffKey, number[]>;   // indices into recipes
  machines: Map<MachineId, Machine>; machinesByMap: Map<string, MachineId[]>;
  /** Only GT machines and the pseudo ones: what a world scan's `mID` and a structure's `BlockRef.mteId` resolve through. */
  machineByMteId: Map<number, Machine>;
  materials: Map<string, GtMaterial>; worldgen: Worldgen;
  nameOf(key: StuffKey): string;
  // optional additions
  fluidContainers?: Array<{ container: ItemKey; empty: ItemKey | null; fluid: FluidKey; amount: number }>;
  warnings?: string[];
  // optional addition (add-on 17): the crop table, in CropsNH's registration order; absent when the export has none
  crops?: CropCard[];
  // optional addition (multi-mod phase 2, the mod profiles, task N3)
  /**
   * The hash of the mod profiles applied to this pack (server/pack/profiles.ts, read from `data/mod-profiles/`), which
   * changed recipe rates the export and any NEI dump left unknown. Absent when none applied. It is the extra part of
   * the pack element of a plan cache key (`packCacheKey`, and planner/plan-store.ts), so editing a profile plans again.
   */
  profilesHash?: string;
}
