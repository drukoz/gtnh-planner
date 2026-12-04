// The NEI recipe dump wire format: what the Java dumper (task N1) writes from a copy of the user's client, and the
// pack loader (task N2) reads. UTF-8 gzip'd JSON Lines (one JSON value per line, every line ends with '\n') plus a
// plain manifest.json, exactly as format.ts, and it works on any GTNH version and for every mod that shows its
// recipes in NEI.
//
// Rules both sides rely on:
// - Item and fluid slots: `in`, `inAlt`, `out`, `fin` and `fout` follow format.ts's item and fluid slot rules
//   (including m == 32767 and the chance scale), and every item number is a 0-based line position in this dump's
//   items.jsonl.gz — never in an export's. Every index used in any file exists there, and every fluid name is a line
//   of this dump's fluids.jsonl.gz.
// - Self-contained: items, fluids and the ore dictionary are the dump's own, so a dump never borrows indices from the
//   export it is merged into; two dumps of one pack agree line for line.
// - Handler id: `<ns>:<local>` — `ns` the handler's mod id lower-cased with every character outside [a-z0-9_]
//   replaced by '_', `local` the handler's overlay id when it has one, else the simple name of its class. One pack
//   gives one id to one handler, so the recipe ids built from it are stable across dumps.
// - `gtMap`: only GregTech's own handler has one — the unlocalized name of the GT recipe map it shows, so its recipes
//   join that map and keep GT's rules.
// - Energy and rate: `eut` is per tick in the handler's own unit (`energy`, EU for GregTech's handler), and `dur` is
//   ticks, written only when the handler knows one (GregTech's, read reflectively); a recipe with no `dur` loads with
//   durationTicks 0 and `flags.rateUnknown` (a mod profile, task N3, can fill it). `sv` is GregTech's special value.
// - Catalysts: `catalysts` are the machines NEI lists for a handler, as item indices of this dump, at most once each;
//   a machine line says what a catalyst is, and `gtMte`, `tier`, `voltage`, `amps` and `kind` are present only for a
//   catalyst that is a GregTech machine block (read reflectively). A catalyst with no item is left out.
// - Manifest: `counts[k]` = the number of lines in NEI_FILES[k]; `mods` maps a mod id to its version, as an export's;
//   `warnings` holds what the dumper could not read. A handler that failed to walk is named in a warning and writes
//   no recipes.
// - Where a dump sits: `NEI_SUBDIR` of an export merges it into that export; a directory whose manifest.json has
//   NEI_DUMP_FORMAT is a pack of its own.

import type { EnergyUnit, MachineKind } from '../../shared/types/pack.ts';
import type { FluidLine, FluidSlot, ItemLine, ItemSlot, OreDictLine } from './format.ts';

export const NEI_DUMP_FORMAT = 'gtnh-planner-nei/1';
/** manifest.json of a dump directory. */
export interface NeiManifest { format: typeof NEI_DUMP_FORMAT; dumpId: string; dumpedAt: string; dumperVersion: string; mcVersion: string; gtVersion: string | null; mods: Record<string, string>; counts: Partial<Record<NeiFileKey, number>>; warnings: string[] }
/** One NEI recipe handler: id `<ns>:<local>` (ns = its mod id lower-cased, chars outside [a-z0-9_] → '_'; local = the handler's overlay id, else its class's simple name), its raw mod id and name, the GT recipe map it shows when it is GregTech's (`gtMap`, the map's unlocalized name), its catalysts (item indices of this dump: the machines NEI lists for it), its recipe count. */
export interface NeiHandlerLine { id: string; handler: string; mod: string; dn: string | null; gtMap?: string; energy: EnergyUnit; catalysts: number[]; recipes: number }
/** A catalyst item, once per item: its name, and for a GregTech machine block its mteId, tier, voltage, amps and kind (read reflectively). */
export interface NeiMachineLine { item: number; name: string; gtMte?: number; tier?: number; voltage?: number; amps?: number; kind?: MachineKind }
/** One recipe of a handler; slots follow format.ts's item and fluid slot rules, item numbers are indices into this dump's items.jsonl.gz. `eut` per tick in the handler's energy unit and `dur` ticks only when known (GregTech's, read reflectively); `sv` GT's special value. */
export interface NeiRecipeLine { handler: string; in: ItemSlot[]; inAlt?: Array<ItemSlot[] | null>; out: ItemSlot[]; fin: FluidSlot[]; fout: FluidSlot[]; eut?: number; dur?: number; sv?: number }

export interface NeiLineTypes { items: ItemLine; fluids: FluidLine; oreDict: OreDictLine; handlers: NeiHandlerLine; machines: NeiMachineLine; recipes: NeiRecipeLine }
export type NeiFileKey = keyof NeiLineTypes;
export const NEI_FILES: { readonly manifest: 'manifest.json' } & { readonly [K in NeiFileKey]: string } = { manifest: 'manifest.json', items: 'items.jsonl.gz', fluids: 'fluids.jsonl.gz', oreDict: 'oredict.jsonl.gz', handlers: 'nei-handlers.jsonl.gz', machines: 'nei-machines.jsonl.gz', recipes: 'nei-recipes.jsonl.gz' };
/** Where a dump sits: `<export dir>/nei/` merges it into that export; a directory whose manifest has NEI_DUMP_FORMAT is a pack of its own. */
export const NEI_SUBDIR = 'nei';
