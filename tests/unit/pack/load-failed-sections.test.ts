// An export in which an optional section failed or was skipped (an API mismatch on another GTNH version, a pack without
// the mod): the section wrote none of its files (format.ts `SECTION_FILES`), so they load empty with one warning for
// the section, while every other missing file still fails the load (load.ts `dirSource`).

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPack } from '../../../src/server/pack/load.ts';
import { makeExport } from '../../helpers/make-export.ts';
import { sampleExportSpec } from '../../helpers/sample-export.ts';

const tmp = () => mkdtemp(join(tmpdir(), 'gp-failed-section-'));

/** The nine files of the exporter's `worldgen` section. */
const WORLDGEN_FILES = ['dimensions', 'celestial', 'oreVeins', 'smallOres', 'undergroundFluids', 'voidMiner', 'gasSiphon', 'spacePump', 'spaceAsteroids'] as const;

const warningFor = (text: string): string => `section ${text} failed in the exporter; its files load empty`;

describe('the files of a failed section', () => {
  it('load empty, with one warning for the section', async () => {
    const dir = await makeExport(join(await tmp(), 'furnace'), {
      ...sampleExportSpec(), omitFiles: ['recipesFurnace'], manifest: { failedSections: ['recipesFurnace'] },
    });
    const pack = await loadPack(dir);
    expect(pack.recipes.filter((r) => r.maps.includes('furnace'))).toEqual([]);
    expect(pack.recipes.some((r) => r.source === 'gt')).toBe(true);   // the rest of the export is there
    expect(pack.warnings!.filter((w) => w.includes('recipesFurnace'))).toEqual([warningFor('recipesFurnace')]);
  });

  it('warns once for a section, not once per file', async () => {
    const dir = await makeExport(join(await tmp(), 'fluids'), {
      ...sampleExportSpec(), omitFiles: ['fluids', 'fluidContainers'], manifest: { failedSections: ['fluids'] },
    });
    const pack = await loadPack(dir);
    expect(pack.fluids.size).toBe(0);
    expect(pack.fluidContainers).toEqual([]);
    expect(pack.warnings!.filter((w) => w.includes('section fluids'))).toEqual([warningFor('fluids')]);
  });

  it('leaves an empty worldgen when the worldgen section failed, the nine files together', async () => {
    const dir = await makeExport(join(await tmp(), 'worldgen'), {
      ...sampleExportSpec(), omitFiles: [...WORLDGEN_FILES], manifest: { failedSections: ['worldgen'] },
    });
    const pack = await loadPack(dir);
    expect(pack.worldgen.dimensions).toEqual([]);
    expect(pack.worldgen.veins).toEqual([]);
    expect(pack.worldgen.fluidSources).toEqual([]);
    expect(pack.worldgen.capabilities.map((c) => c.key)).toEqual(['low_gravity']);   // only the planner's own, which needs no export
    expect(pack.items.size).toBeGreaterThan(0);
    expect(pack.warnings!.filter((w) => w.includes('section worldgen'))).toEqual([warningFor('worldgen')]);
  });

  it('and of a skipped section, which loads the same way', async () => {
    const dir = await makeExport(join(await tmp(), 'skipped'), {
      ...sampleExportSpec(), omitFiles: ['recipesAssemblyLine'], manifest: { skippedSections: ['recipesAssemblyLine'] },
    });
    const pack = await loadPack(dir);
    expect(pack.recipes.filter((r) => r.maps.includes('assemblyline'))).toEqual([]);
    expect(pack.recipes.some((r) => r.source === 'gt')).toBe(true);
    expect(pack.warnings!.filter((w) => w.includes('recipesAssemblyLine'))).toEqual([warningFor('recipesAssemblyLine')]);
  });

  it('are read normally, and cost no warning, when the section left them behind', async () => {
    const dir = await makeExport(join(await tmp(), 'left-behind'), {
      ...sampleExportSpec(), manifest: { failedSections: ['recipesFurnace'] },
    });
    const pack = await loadPack(dir);
    expect(pack.recipes.filter((r) => r.maps.includes('furnace')).length).toBeGreaterThan(0);
    expect(pack.warnings!.filter((w) => w.includes('recipesFurnace'))).toEqual([]);
  });
});

describe('a missing file no failed section explains', () => {
  it('still fails the load', async () => {
    await expect(loadPack(await makeExport(join(await tmp(), 'unexplained'), { ...sampleExportSpec(), omitFiles: ['recipesFurnace'] })))
      .rejects.toMatchObject({
        name: 'ExportFormatError', file: 'recipes-furnace.jsonl.gz', line: 0,
        message: 'recipes-furnace.jsonl.gz:0: required file is missing',
      });
  });

  it('when the manifest names another section: a failed section excuses only its own files', async () => {
    await expect(loadPack(await makeExport(join(await tmp(), 'other-section'), {
      ...sampleExportSpec(), omitFiles: ['recipesFurnace'], manifest: { failedSections: ['worldgen'] },
    }))).rejects.toMatchObject({ file: 'recipes-furnace.jsonl.gz', message: 'recipes-furnace.jsonl.gz:0: required file is missing' });
  });

  it('so that a section writing several files excuses every one of them, and only those', async () => {
    const both = await loadPack(await makeExport(join(await tmp(), 'section-files'), {
      ...sampleExportSpec(), omitFiles: ['recipeMaps', 'recipesGt'], manifest: { skippedSections: ['recipeMaps'] },
    }));
    expect(both.recipes.filter((r) => r.source === 'gt')).toEqual([]);
    expect(both.warnings!.filter((w) => w.includes('recipeMaps'))).toEqual([warningFor('recipeMaps')]);
    await expect(loadPack(await makeExport(join(await tmp(), 'neighbour'), {
      ...sampleExportSpec(), omitFiles: ['recipesCrafting'], manifest: { failedSections: ['recipesFurnace'] },
    }))).rejects.toMatchObject({ file: 'recipes-crafting.jsonl.gz' });
  });
});
