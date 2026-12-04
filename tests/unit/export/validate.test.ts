import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Pack } from '../../../src/shared/types/pack.ts';
import { validateExport } from '../../../src/server/export/validate.ts';
import { loadPack } from '../../../src/server/pack/load.ts';
import { makeExport, type ExportSpec } from '../../helpers/make-export.ts';
import { SAMPLE, sampleExportSpec, sampleInlineCrop } from '../../helpers/sample-export.ts';

const exportOf = async (spec: ExportSpec) => makeExport(join(await mkdtemp(join(tmpdir(), 'gp-val-')), 'x'), spec);
/** The export `spec` describes, loaded: what `validateExport` compares a new export with. */
const packOf = async (spec: ExportSpec): Promise<Pack> => loadPack(await exportOf(spec));
const codes = (r: { issues: Array<{ level: string; code: string }> }, level: string) => r.issues.filter((i) => i.level === level).map((i) => i.code);
const issueOf = (r: { issues: Array<{ code: string; level: string; text: string }> }, code: string) => r.issues.find((i) => i.code === code);

/** The sample export with the maps a pack of this size has: 151 maps, 20 recipes, 8 machines, 24 items, 3 veins. */
const full = (): ExportSpec => ({ ...sampleExportSpec(), fillerMaps: 140 });

describe('validateExport', () => {
  it('accepts a complete export and lists warnings', async () => {
    const r = await validateExport(await exportOf(full()));
    expect(r.ok).toBe(true);
    expect(codes(r, 'error')).toEqual([]);
    expect(codes(r, 'warn')).toEqual(expect.arrayContaining(['name-failures']));
    expect(codes(r, 'warn')).not.toContain('missing-names');
    expect(codes(r, 'warn')).not.toContain('few-maps');   // 151 maps, and no active export to compare with
    expect(r.summary).toMatch(/^items 24 · fluids 11 · recipes \d+ · maps 154 · machines 8 · structures 1 · veins 3 · dimensions \d+$/);
  });

  it('rejects a missing marker, EXPORT_FAILED, no recipe maps, no GT recipes and a damaged file', async () => {
    expect(codes(await validateExport(await exportOf({ ...full(), marker: null })), 'error')).toContain('no-marker');
    expect(codes(await validateExport(await exportOf({ ...full(), marker: 'EXPORT_FAILED' })), 'error')).toContain('export-failed');
    const noMaps = await validateExport(await exportOf({ ...full(), recipeMaps: [], recipesGt: [], fillerMaps: 0 }));
    expect(codes(noMaps, 'error')).toContain('no-maps');
    expect(codes(await validateExport(await exportOf({ ...full(), recipesGt: [] })), 'error')).toContain('no-gt-recipes');
    const damaged = await validateExport(await exportOf({ ...full(), rawLines: { fluids: ['{oops'] } }));
    expect(damaged.issues).toContainEqual(expect.objectContaining({ level: 'error', code: 'load-failed', text: expect.stringContaining('fluids.jsonl.gz') }));
  });

  it('warns about missing spot names, cleanroom and programmed-circuit recipes', async () => {
    const spec = full();
    spec.items = spec.items!.map((i) => (i.dn === 'Iron Dust' ? { ...i, dn: 'Eisenstaub' } : i));
    spec.recipesGt = spec.recipesGt!.map(({ meta, ...r }) => ({ ...r, in: r.in.filter((s) => s === null || s[0] !== 5) }));
    const warns = codes(await validateExport(await exportOf(spec)), 'warn');
    expect(warns).toEqual(expect.arrayContaining(['missing-names', 'no-cleanroom', 'no-circuit']));
  });

  it('counts the items of the item table, not the crop items, in its summary and in the share of name failures', async () => {
    // 75 more items make 99 in the item table, of which the sample's one name failure is more than 1 %; with the three
    // crop items of the crop table it would be one of 102, less than 1 %
    const spec = { ...full(), crops: [sampleInlineCrop()] };
    spec.items = [...spec.items!, ...Array.from({ length: 75 }, (_, m) => ({ id: 'examplemod:filler', m, dn: `Filler ${m}` }))];
    const r = await validateExport(await exportOf(spec));
    expect(r.pack!.items.size).toBe(102);
    expect(r.summary).toMatch(/^items 99 · /);
    expect(r.issues).toContainEqual({
      level: 'warn', code: 'name-failures', text: '1 of 99 items have no English name (more than 1 %), e.g. examplemod:broken@0',
    });
  });

  it('names the structures with hatch rules in the summary', async () => {
    const spec = full();
    spec.structures = spec.structures!.map((s) => (s.id === SAMPLE.ebf ? { ...s, elements: [{ ch: 'b', hatches: ['input_bus'] }], elementOf: [0, -1, 0] } : s));
    const r = await validateExport(await exportOf(spec));
    expect(r.summary).toContain('structures 1 (1 with hatch rules) · veins 3');
  });

  it('warns about too few maps only when there is no active export to compare with', async () => {
    const small = await exportOf(sampleExportSpec());   // 11 recipe maps
    const r = await validateExport(small);
    expect(r.ok).toBe(true);   // a warning, not an error: MIN_RECIPE_MAPS only speaks when the pack version is unknown
    expect(issueOf(r, 'few-maps')).toEqual({ level: 'warn', code: 'few-maps', text: expect.stringContaining('11 recipe maps') });

    const against = await validateExport(small, { previous: await packOf(full()) });
    expect(against.issues).not.toContainEqual(expect.objectContaining({ code: 'few-maps', level: 'warn' }));
  });

  it('errors when the new export has less than half of the recipe maps or recipes of the active one', async () => {
    const previous = await packOf(full());   // 151 maps and 20 recipes
    const fewMaps = await validateExport(await exportOf(sampleExportSpec()), { previous });
    expect(fewMaps.ok).toBe(false);
    expect(issueOf(fewMaps, 'few-maps')).toEqual({
      level: 'error', code: 'few-maps', text: 'the export has 11 maps, the active export has 151: less than half of them',
    });

    const fewRecipes = await validateExport(await exportOf({
      ...full(), recipesGt: sampleExportSpec().recipesGt!.slice(0, 1), recipesCrafting: [], recipesFurnace: [], recipesAssemblyLine: [],
    }), { previous });
    expect(codes(fewRecipes, 'error')).toEqual(['few-recipes']);
    expect(issueOf(fewRecipes, 'few-recipes')!.text).toBe('the export has 1 recipes, the active export has 20: less than half of them');
  });

  it('warns about counts fallen by more than 10 % against the active export, naming each with old → new', async () => {
    const previous = await packOf(full());
    const r = await validateExport(await exportOf({ ...full(), fillerMaps: 100, oreVeins: [], smallOres: [] }), { previous });
    expect(r.ok).toBe(true);
    expect(issueOf(r, 'counts-dropped')).toEqual({
      level: 'warn', code: 'counts-dropped', text: 'more than 10 % fewer than the active export: maps 151 → 111, veins 3 → 0',
    });
    expect(codes(r, 'warn')).not.toContain('few-maps');   // with a previous export, MIN_RECIPE_MAPS does not speak
  });

  it('says nothing about the counts when the new export matches the active one', async () => {
    const spec = full();
    const r = await validateExport(await exportOf(spec), { previous: await packOf(spec) });
    expect(r.ok).toBe(true);
    expect(codes(r, 'warn')).not.toEqual(expect.arrayContaining(['counts-dropped', 'pack-changed']));
  });

  it('reports what the pack update changed: versions and the mods added, removed and bumped', async () => {
    const previous = await packOf(full());   // packVersion 2.9.0-RC-1, GT 5.09.54.183, mods minecraft and gregtech
    const r = await validateExport(await exportOf({
      ...full(),
      manifest: {
        packVersion: '2.9.0', gtVersion: '5.09.55.0',
        mods: { minecraft: '1.7.10', gregtech: '5.09.55.0', appeng: '12.9.0.1', gtnh: '2.9.0' },
      },
    }), { previous });
    expect(r.ok).toBe(true);
    expect(issueOf(r, 'pack-changed')).toEqual({
      level: 'warn', code: 'pack-changed',
      text: 'the pack changed: packVersion 2.9.0-RC-1 → 2.9.0, gtVersion 5.09.54.183 → 5.09.55.0; '
        + 'mods added: appeng 12.9.0.1, gtnh 2.9.0; mods changed: gregtech 5.09.54.183 → 5.09.55.0',
    });
  });

  it('names at most 10 mods of each kind in pack-changed and counts the rest', async () => {
    const previous = await packOf({
      ...full(), manifest: { mods: { gtnh: '2.9.0', gregtech: '5.09.54.183', minecraft: '1.7.10' } },
    });
    const added = Object.fromEntries(Array.from({ length: 12 }, (_, n) => [`mod${String(n + 1).padStart(2, '0')}`, '1.0']));
    const r = await validateExport(await exportOf({ ...full(), manifest: { mods: { ...added, gregtech: '5.09.54.183', minecraft: '1.7.10' } } }), { previous });
    expect(issueOf(r, 'pack-changed')!.text).toBe(
      'the pack changed: mods added: ' + Array.from({ length: 10 }, (_, n) => `mod${String(n + 1).padStart(2, '0')} 1.0`).join(', ')
      + ', and 2 more; mods removed: gtnh 2.9.0',
    );
  });

  it('warns when the exporter was built against another GregTech than the pack runs', async () => {
    const r = await validateExport(await exportOf({ ...full(), manifest: { builtAgainstGt: '5.09.54.183', gtVersion: '5.09.55.0' } }));
    expect(issueOf(r, 'gt-version-mismatch')).toEqual({
      level: 'warn', code: 'gt-version-mismatch',
      text: 'the exporter was built against GT 5.09.54.183, the pack runs GT 5.09.55.0; sections that did not match are listed under failed sections',
    });

    const matched = await validateExport(await exportOf({ ...full(), manifest: { builtAgainstGt: '5.09.54.183' } }));
    expect(codes(matched, 'warn')).not.toContain('gt-version-mismatch');
  });
});
