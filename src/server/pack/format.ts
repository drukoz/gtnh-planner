// The export wire format: what the Java exporter (exporter-mod/) writes and the pack loader reads.
// UTF-8 gzip'd JSON Lines (one JSON value per line, every line ends with '\n') plus a plain manifest.json.
//
// Rules both sides rely on:
// - Item index: `i` = 0-based line position in items.jsonl.gz; every index used in any file exists there.
// - m == 32767: wildcard (only from ore-dictionary lists or recipe stacks with wildcard damage); never a real variant.
// - Item slot: null keeps the slot position; amount 0 = not consumed; chance on GT's 1/10000 scale, omitted when 10000.
// - Fluid slot: litres; chance as for items.
// - inAlt[i], finAlt[i]: alternatives for slot i of in/fin; null or [] = none.
// - meta: every GT metadata entry by identifier, as JSON that is the same on every export of one pack (the loader
//   hashes it into the recipe id): booleans and finite numbers as they are, ItemStack as { "item": index } at any
//   depth, FluidStack as [fluid name, litres], enums by name, arrays and lists element by element, sets sorted, maps
//   and other objects as objects keyed by name (an object's instance fields); never Object.toString, whose identity
//   hash changes from run to run. null only inside arrays.
// - Dimension names: GT ore-gen names exactly as GT stores them (Overworld, The End, EndAsteroid, moon, Underdark);
//   the loader normalizes.
// - Material keys: gt: / bw: / gtpp: + IOreMaterial.getInternalName().
// - Structure coordinates: canonical orientation (controller front faces north, -z); x east, y up, z south;
//   origin = min corner of blocks and air cells, so every coordinate is >= 0.
// - Structure elements (exporter 0.6.0+): elements[k] is one element of GT's structure definition — ch its shape
//   character when the definition names one, hatches the hatch kinds (src/shared/gt/hatch-kinds.ts, in that order)
//   GT's own structure check took on the element's probe cell; elementOf[i] is the element of blocks[i], or -1 for
//   the controller and for a cell GT's check never reached or that two elements checked. The two come together or
//   not at all.
// - Item slot counts (exporter 0.6.0+): itemInSlots / itemOutSlots on a GT basic machine's line are its input slots
//   (mInputSlotCount) and output slots (mOutputItems.length); every other machine and every older export has neither.
// - Furnace ef / mw: the output GT's own electric furnace / microwave lookup returned for that input; mw is omitted
//   when the microwave would explode, burn or reject it.
// - electric: only for a non-wildcard item that is an IC2 IElectricItem with a finite maxCharge > 0.
// - Crop table: adds no line to items.jsonl.gz, so an export with it has the items and recipe ids of one without it;
//   an item the item table lacks is written inline in the crop line (CropItemRef).
// - Failed and skipped sections: an optional section that throws is listed in the manifest's failedSections and the
//   export goes on; one named by -Dgtnhplanner.skipSections in skippedSections. Neither wrote any file of its
//   SECTION_FILES entry, and the loader reads the ones it lacks as empty, with one warning per section.
// - Markers: EXPORT_OK or EXPORT_FAILED is written after every other file is closed.
// - Format versions: the loader reads /1 (every export written before /2) and /2. /2 adds the manifest's
//   mcVersion and loader, and an optional ns on a machine line (the namespace of a machine a later adapter
//   contributes; absent means GregTech, as in /1).

import type { MachineKind, OrePart } from '../../shared/types/pack.ts';

export const EXPORT_FORMAT = 'gtnh-planner-export/2';
/** The format of every export written before /2; the loader reads it too and synthesises its missing fields. */
export const EXPORT_FORMAT_V1 = 'gtnh-planner-export/1';
export type ExportFormat = typeof EXPORT_FORMAT | typeof EXPORT_FORMAT_V1;
export const MARKER_OK = 'EXPORT_OK';
export const MARKER_FAILED = 'EXPORT_FAILED';

export type ItemSlot = null | [item: number, amount: number] | [item: number, amount: number, chance: number];
export type FluidSlot = null | [fluid: string, litres: number] | [fluid: string, litres: number, chance: number];
/** A `meta` value; an object that is exactly `{ item: number }` is an item reference. */
export type MetaValue = boolean | number | string | null | MetaValue[] | { [key: string]: MetaValue };
export type CraftingSlot = null | number | { ore: string } | number[];

export interface ItemLine { i: number; id: string; m: number; nid?: number; nbt?: string; un?: string | null; dn?: string | null; od?: string[]; gtPrefix?: string; gtMat?: string; gtAmt?: number; electric?: { maxCharge: number; tier: number; canProvideEnergy: boolean } }
export interface FluidLine { id: string; nid?: number; un?: string | null; dn?: string | null; temp: number; gas: boolean; density?: number }
export interface FluidContainerLine { container: number; empty: number | null; fluid: string; amount: number }
export interface OreDictLine { ore: string; items: number[] }
export interface RecipeMapLine { i: number; id: string; dn?: string | null; amps: number; maxIn?: number; maxOut?: number; maxFIn?: number; maxFOut?: number; svFormatter?: string; svKey?: string; dynamic?: 'overwrite' | 'fallback' | 'modify'; cats?: string[]; catalysts?: number[]; recipes: number }
export interface GtRecipeLine { map: number; in: ItemSlot[]; out: ItemSlot[]; fin: FluidSlot[]; fout: FluidSlot[]; eut: number; dur: number; sv?: number; inAlt?: Array<ItemSlot[] | null>; finAlt?: Array<FluidSlot[] | null>; disabled?: true; hidden?: true; fake?: true; needsEmptyOut?: true; nbtSensitive?: true; special?: number; cat?: string; meta?: Record<string, MetaValue>; owners?: string[] }
export interface AssemblyLineLine { research: number | null; researchTime: number; researchVoltage: number; in: ItemSlot[]; inAlt?: Array<ItemSlot[] | null>; fin: FluidSlot[]; out: ItemSlot; eut: number; dur: number }
export interface CraftingLine { cls: string; shape: 'shaped' | 'shapeless' | 'opaque'; w?: number; h?: number; mirrored?: boolean; in?: CraftingSlot[]; out: ItemSlot }
export interface FurnaceLine { in: number; out: [number, number]; xp: number; ef?: [number, number]; mw?: [number, number] }
export interface MachineLine {
  id: number; name: string; cls: string; dn?: string | null; item: number | null; kind: MachineKind;
  // optional addition (/2): the namespace of a machine a later adapter contributes; absent means GregTech
  ns?: string;
  tier?: number; voltage?: number; amps?: number; maps?: string[]; mapsError?: string; perfectOC?: boolean; heatOC?: boolean;
  cable?: { voltage: number; amps: number; lossPerBlock: number; insulated: boolean; material: string | null };
  fluidPipe?: { capacityPerSecond: number; pipes: number; maxTemp: number; gasProof: boolean; material: string | null };
  itemPipe?: { slots: number; tickTime: number; stepSize: number; restrictive: boolean; material: string | null };
  batterySlots?: number; steamPerSecondMax?: number; turbineEfficiency?: number;
  // optional addition (add-on 20): the "Item slot counts" rule above
  itemInSlots?: number; itemOutSlots?: number;
}
/** One element of a structure line: the "Structure elements" rule above. */
export interface StructureElementLine { ch?: string; hatches: string[] }
export interface StructureLine {
  id: number; size: [number, number, number]; controller: [number, number, number]; palette: Array<{ id: string; meta: number; mte?: number }>; blocks: Array<[number, number, number, number]>; air: Array<[number, number, number]>; truncated?: true;
  // optional addition (add-on 20): GT's own hatch rules, both or neither (the "Structure elements" rule above)
  elements?: StructureElementLine[]; elementOf?: number[];
}
export interface MaterialLine { name: string; dn?: string | null; rgba: [number, number, number, number]; iconSet: string; byproducts: string[]; oreMultiplier?: number; byproductMultiplier?: number }
export interface OreMaterialLine { key: string; family: 'gt' | 'bw' | 'gtpp'; name: string; id?: number; dn?: string | null; rgba?: [number, number, number, number]; iconSet?: string; byproducts: string[]; parts: Partial<Record<OrePart, number>> }
export interface DimensionLine { id: number | null; provider?: string | null; name: string; display?: string | null; mod?: string | null; ore?: { type: string; veinChance?: number; voidMinable: boolean }; body?: string | null; airIntake?: string | null }
export interface CelestialLine { name: string; display?: string | null; kind: 'star' | 'planet' | 'moon' | 'satellite'; parent?: string | null; tier: number; dim?: number | null; reachable: boolean }
export interface OreVeinLine { name: string; weight: number; density: number; size: number; dims: string[]; yByDim: Record<string, [number, number]>; primary: string; secondary: string; between: string; sporadic: string; stoneSpecific: boolean }
export interface SmallOreLine { name: string; amount: number; y: [number, number]; dims: string[]; material: string }
export interface UndergroundFluidLine { key: string; dims: number[]; fluids: Array<{ fluid: string; chance: number; min: number; max: number; decrease: number }> }
export interface VoidMinerLine { dim: string; drops: Array<{ item: number; weight: number }>; extra: Array<{ item: number; weight: number }> }
export interface GasSiphonLine { planet: string; tier: number; depths: Array<[depth: number, fluid: string, amount: number]> }
export interface SpacePumpLine { planetType: number; gasType: number; fluid: string; amount: number }
export interface SpaceAsteroidLine { name: string; outputs: number[]; chances: number[]; moduleTier: number; droneTiers: [number, number]; distance: [number, number]; weight: number }
/**
 * An item a crop line names: its index in items.jsonl.gz when the item table has it, else the item itself, inline
 * (exporter 0.5.1). Exporter 0.5.0 wrote indices only and added the items the table lacked to it, which gave the export
 * more items, wildcard options and recipe ids than one without the crop table.
 */
export type CropItemRef = number | CropInlineItem;
/**
 * An item of the crop table that the item table lacks: `key` is `<registry name>@<damage>` (the item key of an NBT-free
 * variant, never the wildcard), `name` its English name, `nbt` its SNBT when the stack has NBT (the loader appends `#`
 * and the hash, as for items.jsonl.gz). A seed is named after its crop, `<crop name> Seeds`: CropsNH's own name format
 * (`cropsnh_genericSeeds.format`), which the game shows once a seed is analyzed.
 */
export interface CropInlineItem { key: string; name: string; nbt?: string }
/**
 * A CropsNH crop card (exporter 0.5.0 and later; items the item table lacks are inline from 0.5.1), lines in CropsNH's
 * registration order: `duration` in growth points; `dropChance` CropsNH's float, widened exactly; each drop's `count`
 * its stack size and `chance` CropsNH's own value on the 1/10000 scale, never clamped, always written, the likeliest
 * drop first (Water Lily's are above 10000: 80000 for its lily pads and 20000 for its pink dye; a Crop Manager's
 * harvest counts at most one success per drop round, while the Industrial Farm multiplies by chance / 10000 uncapped);
 * `liked` biome dictionary tags by name; `soils` by item key, each once, where a soil the item table lacks is the variant
 * its block drops (`Block.damageDropped`: a rotated log is its log) and a wildcard soil (any variant of the block) is its
 * variant 0; `requirements` the simple class names of its growth requirements in the card's order; `seed` null for a
 * card without a seed item; `minSeedBedTier` −1 for any Seed Bed.
 */
export interface CropLine { id: string; name: string; tier: number; duration: number; dropChance: number; drops: Array<{ item: CropItemRef; count: number; chance: number }>; liked: string[]; soils: CropItemRef[]; requirements: string[]; seed: CropItemRef | null; minSeedBedTier: number }

export interface ExportLineTypes {
  items: ItemLine; fluids: FluidLine; fluidContainers: FluidContainerLine; oreDict: OreDictLine; recipeMaps: RecipeMapLine;
  recipesGt: GtRecipeLine; recipesAssemblyLine: AssemblyLineLine; recipesCrafting: CraftingLine; recipesFurnace: FurnaceLine;
  machines: MachineLine; structures: StructureLine; materials: MaterialLine; oreMaterials: OreMaterialLine;
  dimensions: DimensionLine; celestial: CelestialLine; oreVeins: OreVeinLine; smallOres: SmallOreLine;
  undergroundFluids: UndergroundFluidLine; voidMiner: VoidMinerLine; gasSiphon: GasSiphonLine; spacePump: SpacePumpLine; spaceAsteroids: SpaceAsteroidLine;
  crops: CropLine;
}
export type ExportFileKey = keyof ExportLineTypes;
export const EXPORT_FILES: { readonly manifest: 'manifest.json' } & { readonly [K in ExportFileKey]: string } = {
  manifest: 'manifest.json',
  items: 'items.jsonl.gz', fluids: 'fluids.jsonl.gz', fluidContainers: 'fluid-containers.jsonl.gz', oreDict: 'oredict.jsonl.gz',
  recipeMaps: 'recipe-maps.jsonl.gz', recipesGt: 'recipes-gt.jsonl.gz', recipesAssemblyLine: 'recipes-assemblyline.jsonl.gz',
  recipesCrafting: 'recipes-crafting.jsonl.gz', recipesFurnace: 'recipes-furnace.jsonl.gz',
  machines: 'machines.jsonl.gz', structures: 'structures.jsonl.gz', materials: 'materials.jsonl.gz', oreMaterials: 'ore-materials.jsonl.gz',
  dimensions: 'dimensions.jsonl.gz', celestial: 'celestial.jsonl.gz', oreVeins: 'ore-veins.jsonl.gz', smallOres: 'small-ores.jsonl.gz',
  undergroundFluids: 'underground-fluids.jsonl.gz', voidMiner: 'void-miner.jsonl.gz', gasSiphon: 'gas-siphon.jsonl.gz',
  spacePump: 'space-pump.jsonl.gz', spaceAsteroids: 'space-asteroids.jsonl.gz',
  crops: 'crops.jsonl.gz',
};
/** Files an export may lack: the crop table comes only from exporter 0.5.0 on (self-contained from 0.5.1), and only with CropsNH installed. */
export const OPTIONAL_EXPORT_FILES: readonly ExportFileKey[] = ['structures', 'crops'];

/**
 * The exporter's sections and the files each writes: the `ctx.jsonl(…)` keys of the section of that name under
 * `exporter-mod/src/main/java/io/github/drukoz/gtnhplanner/export/sections/`, keyed by `ExportSection.name()` (the same
 * name `manifest.json` lists in `failedSections` and `skippedSections`). A section that failed or was skipped wrote
 * none of its files, so the loader reads the ones it lacks as empty (load.ts, `dirSource`).
 * `items`, `manifest.json` and the markers are written after the last section and belong to no section; the
 * `textures` section writes `textures.json.gz`, which is not one of `EXPORT_FILES` (assets/textures-dump.ts).
 * Both tables — this one and the Java sections — must stay in step.
 */
export const SECTION_FILES: Readonly<Record<string, readonly ExportFileKey[]>> = {
  fluids: ['fluids', 'fluidContainers'],
  oreDict: ['oreDict'],
  recipeMaps: ['recipeMaps', 'recipesGt'],
  recipesAssemblyLine: ['recipesAssemblyLine'],
  recipesCrafting: ['recipesCrafting'],
  recipesFurnace: ['recipesFurnace'],
  machines: ['machines'],
  structures: ['structures'],
  materials: ['materials', 'oreMaterials'],
  worldgen: ['dimensions', 'celestial', 'oreVeins', 'smallOres', 'undergroundFluids', 'voidMiner', 'gasSiphon', 'spacePump', 'spaceAsteroids'],
  crops: ['crops'],
};

export interface ManifestFile {
  format: ExportFormat; exportId: string; exporterVersion: string; exportedAt: string; packVersion: string; gtVersion: string;
  // optional addition (/2): the Minecraft version and loader the export came from (a /1 manifest loads with
  // mcVersion '1.7.10' and loader 'unknown', which the loader synthesises)
  mcVersion: string; loader: string;
  mods: Record<string, string>;
  // counts[k] = number of lines in EXPORT_FILES[k]; optional addition (add-on 20): counts.hatchRules = the structure
  // lines with elements (exporter 0.6.0+)
  counts: Partial<Record<ExportFileKey | 'hatchRules', number>>;
  nameFailures: number; nameFailureSamples: string[]; sectionMillis: Record<string, number>;
  failedSections: string[]; skippedSections: string[]; warnings: string[];
  // optional addition (export checks V2b): the GregTech version the exporter jar was built against, written by
  // exporter builds from V1 on; the export checks warn when it differs from gtVersion
  builtAgainstGt?: string;
}
