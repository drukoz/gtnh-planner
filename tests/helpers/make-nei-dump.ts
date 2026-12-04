// Writes synthetic NEI recipe dump directories in the wire format of src/server/pack/nei-format.ts (architecture §6.3
// entry 56), so tests never need a dump taken from a real client. The style follows make-export.ts: every part is
// optional, `i` of an item line is its position, and the manifest's counts are the lines written.

import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { FluidLine, ItemLine, OreDictLine } from '../../src/server/pack/format.ts';
import {
  NEI_DUMP_FORMAT, NEI_FILES, type NeiFileKey, type NeiHandlerLine, type NeiMachineLine, type NeiManifest, type NeiRecipeLine,
} from '../../src/server/pack/nei-format.ts';
import { writeJsonlGz } from './make-export.ts';

/** The lines of each dump file, with `i` of an item line not yet assigned. */
type NeiLines = {
  [K in NeiFileKey]: K extends 'items' ? Array<Omit<ItemLine, 'i'>>
    : K extends 'fluids' ? FluidLine[]
      : K extends 'oreDict' ? OreDictLine[]
        : K extends 'handlers' ? NeiHandlerLine[]
          : K extends 'machines' ? NeiMachineLine[]
            : NeiRecipeLine[];
};

/** What `makeNeiDump` writes. Every part is optional: a missing line array becomes an empty file. */
export interface NeiDumpSpec extends Partial<NeiLines> {
  /** Merged over the default manifest; `counts` always come from the lines written (see `countOverrides`). */
  manifest?: Partial<NeiManifest>;
  omitFiles?: NeiFileKey[];
  countOverrides?: Partial<Record<NeiFileKey, number>>;
}

const FILE_KEYS = Object.keys(NEI_FILES).filter((k): k is NeiFileKey => k !== 'manifest');

function defaultManifest(dumpId: string): NeiManifest {
  return {
    format: NEI_DUMP_FORMAT, dumpId, dumpedAt: '2026-12-04T12:00:00Z', dumperVersion: '0.1.0',
    mcVersion: '1.7.10', gtVersion: '5.09.54.183', mods: { minecraft: '1.7.10', gregtech: '5.09.54.183' },
    counts: {}, warnings: [],
  };
}

function linesOf(spec: NeiDumpSpec, key: NeiFileKey): readonly unknown[] {
  if (key === 'items') return (spec.items ?? []).map((item, i) => ({ i, ...item }));
  return spec[key] ?? [];
}

/**
 * The dump `spec` describes: the manifest (counts = lines written, or `countOverrides`) and the lines of every file
 * except `omitFiles`. Shared by `makeNeiDump` and by tests that read the lines back.
 */
export function neiDumpToFiles(spec: NeiDumpSpec, dumpId: string): { manifest: NeiManifest; files: Partial<Record<NeiFileKey, unknown[]>> } {
  const omitted = new Set(spec.omitFiles);
  const files: Partial<Record<NeiFileKey, unknown[]>> = {};
  const counts: NeiManifest['counts'] = {};
  for (const key of FILE_KEYS) {
    if (omitted.has(key)) continue;
    const lines = [...linesOf(spec, key)];
    files[key] = lines;
    counts[key] = lines.length;
  }
  const manifest: NeiManifest = { ...defaultManifest(dumpId), ...spec.manifest, counts: { ...counts, ...spec.countOverrides } };
  return { manifest, files };
}

/**
 * Writes every file of `NEI_FILES` except `omitFiles` into `dir` (created if needed), then `manifest.json`. Returns
 * `dir`; the manifest's `dumpId` is its basename, as an export's `exportId` is.
 */
export async function makeNeiDump(dir: string, spec: NeiDumpSpec = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const { manifest, files } = neiDumpToFiles(spec, basename(dir));
  for (const key of FILE_KEYS) {
    const lines = files[key];
    if (lines !== undefined) await writeJsonlGz(join(dir, NEI_FILES[key]), lines);
  }
  await writeFile(join(dir, NEI_FILES.manifest), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}
