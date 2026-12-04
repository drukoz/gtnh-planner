// Checks a finished export before it may become the active one (export-mod.md §7 first-run checklist,
// materials-availability.md §8.6). Errors block activation; warnings are printed and the export is still used.
// The size checks compare the new export with the one that is active now (`opts.previous`) instead of with the
// numbers of one pack version, so a GTNH update with other counts passes; only without a previous export does
// MIN_RECIPE_MAPS say what a pack of this planner's size holds.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pack, PackManifest } from '../../shared/types/pack.ts';
import { tableItemCount } from '../pack/crops.ts';
import { MARKER_FAILED, MARKER_OK } from '../pack/format.ts';
import { loadPack } from '../pack/load.ts';
import { allMachines } from '../pack/lookup.ts';

export interface ValidationIssue { level: 'error' | 'warn'; code: string; text: string }
/** `ok` = no issue of level error; `pack` is null when the export could not be loaded. */
export interface ValidationReport { ok: boolean; issues: ValidationIssue[]; pack: Pack | null; summary: string }
/** `previous` is the export that is active now; the counts and the mod list are compared with it when it is given. */
export interface ValidationOptions { previous?: Pack | null }

/** The recipe maps a pack of this planner's size has; used only when there is no previous export to compare with. */
export const MIN_RECIPE_MAPS = 140;
/** How many lines of EXPORT_FAILED, name-failure samples and loader warnings an issue quotes. */
const QUOTED = 5;
/** How many mods of each kind (added, removed, changed) the `pack-changed` line names before it counts the rest. */
const MODS_QUOTED = 10;
/** A count of the new export under this share of the active export's is a `counts-dropped` warning. */
const DROP = 0.9;
const CIRCUIT = 'gregtech:gt.integrated_circuit@';

/** The counts the new export is compared with the active one by, in the order the `counts-dropped` warning names them. */
const COUNT_NAMES = ['maps', 'recipes', 'machines', 'items', 'veins'] as const;
type CountName = (typeof COUNT_NAMES)[number];

/** The first lines of the export's EXPORT_FAILED marker (its time and the start of the stack trace); null when there is none. */
export async function exportFailureLines(dir: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(join(dir, MARKER_FAILED), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return [`(${MARKER_FAILED} exists but cannot be read: ${err instanceof Error ? err.message : String(err)})`];
  }
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, QUOTED);
}

const indented = (lines: readonly string[]) => lines.map((line) => `\n    ${line}`).join('');

/**
 * `items <n> · fluids <n> · …`, every number taken from the loaded Pack (ruling R2); `structures <n>` says how many have
 * hatch rules (exporter 0.6.0+) when some do.
 */
function summarize(pack: Pack): string {
  const machines = allMachines(pack);
  const { veins, dimensions } = pack.worldgen;
  const hatchRules = machines.filter((m) => m.structure?.elements !== undefined).length;
  return [
    `items ${tableItemCount(pack.items)}`, `fluids ${pack.fluids.size}`, `recipes ${pack.recipes.length}`, `maps ${pack.maps.size}`,
    `machines ${machines.length}`, `structures ${machines.filter((m) => m.structure !== undefined).length}${hatchRules > 0 ? ` (${hatchRules} with hatch rules)` : ''}`,
    `veins ${veins.length}`, `dimensions ${dimensions.length}`,
  ].join(' · ');
}

type Report = (code: string, text: string) => void;

/** The numbers two exports are compared by. `maps` is what the exporter wrote, so two exports of one pack agree. */
function countsOf(pack: Pack): Record<CountName, number> {
  return {
    maps: pack.manifest.counts.recipeMaps ?? 0,
    recipes: pack.recipes.length,
    machines: allMachines(pack).length,
    items: tableItemCount(pack.items),
    veins: pack.worldgen.veins.length,
  };
}

const only = (line: string | null): string[] => (line === null ? [] : [line]);

/** `mods <kind>: <at most MODS_QUOTED entries>, and n more`; null when no mod is in this list. */
function modList(kind: 'added' | 'removed' | 'changed', ids: readonly string[], show: (id: string) => string): string | null {
  if (ids.length === 0) return null;
  const named = ids.slice(0, MODS_QUOTED).map(show).join(', ');
  return `mods ${kind}: ${named}${ids.length > MODS_QUOTED ? `, and ${ids.length - MODS_QUOTED} more` : ''}`;
}

/**
 * One line on what the pack update changed: `packVersion` and `gtVersion` old → new, and the mods added, removed and
 * given a new version, every mod list sorted by mod id and naming at most `MODS_QUOTED` of them. Null when both
 * manifests describe the same pack, so re-exporting one pack stays a clean run.
 */
function packChanged(was: PackManifest, now: PackManifest): string | null {
  const byId = (ids: string[]) => ids.sort((a, b) => a.localeCompare(b));
  const added = byId(Object.keys(now.mods).filter((id) => !(id in was.mods)));
  const removed = byId(Object.keys(was.mods).filter((id) => !(id in now.mods)));
  const bumped = byId(Object.keys(now.mods).filter((id) => id in was.mods && was.mods[id] !== now.mods[id]));
  const versions = (['packVersion', 'gtVersion'] as const).filter((k) => was[k] !== now[k]).map((k) => `${k} ${was[k]} → ${now[k]}`);
  const parts = [
    ...only(versions.length > 0 ? versions.join(', ') : null),
    ...only(modList('added', added, (id) => `${id} ${now.mods[id]}`)),
    ...only(modList('removed', removed, (id) => `${id} ${was.mods[id]}`)),
    ...only(modList('changed', bumped, (id) => `${id} ${was.mods[id]} → ${now.mods[id]}`)),
  ];
  return parts.length === 0 ? null : `the pack changed: ${parts.join('; ')}`;
}

/**
 * The checks that compare the new export with the one that is active now: fewer than half of its recipe maps or
 * recipes is an error (`few-maps` and `few-recipes`), a count fallen by more than 10 % a `counts-dropped` warning
 * naming each with old → new, and every change of the pack itself one `pack-changed` line.
 */
function checkPrevious(pack: Pack, previous: Pack, error: Report, warn: Report): void {
  const now = countsOf(pack);
  const was = countsOf(previous);
  const halved = new Set<CountName>();
  for (const [name, code] of [['maps', 'few-maps'], ['recipes', 'few-recipes']] as const) {
    if (was[name] > 0 && now[name] * 2 < was[name]) {
      error(code, `the export has ${now[name]} ${name}, the active export has ${was[name]}: less than half of them`);
      halved.add(name);
    }
  }
  const drops = COUNT_NAMES.filter((name) => !halved.has(name) && was[name] > 0 && now[name] < was[name] * DROP);
  if (drops.length > 0) {
    warn('counts-dropped', `more than 10 % fewer than the active export: ${drops.map((name) => `${name} ${was[name]} → ${now[name]}`).join(', ')}`);
  }
  const changed = packChanged(previous.manifest, pack.manifest);
  if (changed !== null) warn('pack-changed', changed);
}

/** The checks that need the loaded pack, errors first. */
function checkPack(pack: Pack, previous: Pack | null, error: Report, warn: Report): void {
  const m = pack.manifest;
  const gt = pack.recipes.filter((r) => r.source === 'gt');
  if (gt.length === 0) error('no-gt-recipes', 'the export has no GregTech recipes');
  const maps = m.counts.recipeMaps ?? 0;
  if (maps === 0) error('no-maps', 'the export has no recipe maps at all');
  else if (previous === null && maps < MIN_RECIPE_MAPS) {
    warn('few-maps', `the export has ${maps} recipe maps, expected at least ${MIN_RECIPE_MAPS} (no active export to compare with)`);
  }

  const items = tableItemCount(pack.items);   // the exporter counts name failures over its item table only
  if (typeof m.nameFailures === 'number' && m.nameFailures > items / 100) {
    const samples = (m.nameFailureSamples ?? []).slice(0, QUOTED);
    warn('name-failures', `${m.nameFailures} of ${items} items have no English name (more than 1 %)`
      + (samples.length > 0 ? `, e.g. ${samples.join(', ')}` : ''));
  }
  const spot = (kind: string, name: string, found: boolean) => {
    if (!found) warn('missing-names', `no ${kind} is named "${name}"; English names may have failed`);
  };
  spot('item', 'Iron Dust', [...pack.items.values()].some((i) => i.name === 'Iron Dust'));
  spot('fluid', 'Molten Iron', [...pack.fluids.values()].some((f) => f.name === 'Molten Iron'));
  spot('machine', 'Electric Blast Furnace', allMachines(pack).some((x) => x.name === 'Electric Blast Furnace'));
  if (!gt.some((r) => r.meta.cleanroom === true)) {
    warn('no-cleanroom', 'no GregTech recipe needs a cleanroom (meta.cleanroom); recipe metadata may be missing');
  }
  if (!gt.some((r) => r.inputs.some((i) => !i.consumed && i.options.some((o) => o.key.startsWith(CIRCUIT))))) {
    warn('no-circuit', 'no GregTech recipe has a programmed circuit as a not-consumed input');
  }

  if (typeof m.builtAgainstGt === 'string' && m.builtAgainstGt !== m.gtVersion) {
    warn('gt-version-mismatch', `the exporter was built against GT ${m.builtAgainstGt}, the pack runs GT ${m.gtVersion}; `
      + 'sections that did not match are listed under failed sections');
  }
  const failed = m.failedSections ?? [];
  if (failed.length > 0) warn('failed-sections', `sections that failed: ${failed.join(', ')}`);
  const skipped = m.skippedSections ?? [];
  if (skipped.length > 0) warn('skipped-sections', `sections skipped: ${skipped.join(', ')}`);
  const warnings = pack.warnings ?? [];
  if (warnings.length > 0) {
    warn('pack-warnings', `${warnings.length} loader warning${warnings.length === 1 ? '' : 's'}`
      + `${warnings.length > QUOTED ? `, the first ${QUOTED}` : ''}:${indented(warnings.slice(0, QUOTED))}`);
  }
  if (previous !== null) checkPrevious(pack, previous, error, warn);
}

/**
 * Checks the export in `dir`: its marker, that it loads, and that it holds what an export of the pack must (GregTech
 * recipes and recipe maps, and when `opts.previous` is the export that is active now, at least half of its recipe maps
 * and recipes) and should (no count down by more than 10 %, an exporter built against the pack's GregTech, English
 * names, cleanroom and programmed-circuit recipes, every section, no loader warnings). With `opts.previous` it also
 * says what the pack update changed (`pack-changed`). Never throws for a broken export: that is a `load-failed` error.
 */
export async function validateExport(dir: string, opts: ValidationOptions = {}): Promise<ValidationReport> {
  const issues: ValidationIssue[] = [];
  const error = (code: string, text: string) => issues.push({ level: 'error', code, text });
  const warn = (code: string, text: string) => issues.push({ level: 'warn', code, text });
  const previous = opts.previous ?? null;

  if (!existsSync(join(dir, MARKER_OK))) error('no-marker', `${MARKER_OK} is missing, so the exporter did not finish`);
  const failure = await exportFailureLines(dir);
  if (failure !== null) error('export-failed', `the exporter wrote ${MARKER_FAILED}:${indented(failure)}`);

  let pack: Pack | null = null;
  try {
    pack = await loadPack(dir);
  } catch (err) {
    error('load-failed', `the export does not load: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (pack !== null) checkPack(pack, previous, error, warn);

  return {
    ok: !issues.some((i) => i.level === 'error'),
    issues,
    pack,
    summary: pack === null ? 'not loaded' : summarize(pack),
  };
}
