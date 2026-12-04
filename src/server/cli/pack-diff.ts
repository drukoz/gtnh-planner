// `npm run pack:diff -- [--json] <old export dir> <new export dir>`, or `--from-active <new export dir>`: what the new
// export changed against the old (the active one with `--from-active`) — mods, recipe maps, per-map recipe counts,
// machines and the item count. Exit 0 on success; 1 when there is no active export, an export or settings file is
// damaged; 2 on bad arguments. It only reads files under `data/export` (and the dirs given on the command line).

import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Pack, PackManifest } from '../../shared/types/pack.ts';
import { activeExportDir, ConfigError, loadConfig, NoActiveExportError } from '../config.ts';
import { diffPacks, type PackDiff } from '../pack/diff.ts';
import { ExportFormatError, loadPack } from '../pack/load.ts';

const USAGE = 'Usage: npm run pack:diff -- [--json] <old export dir> <new export dir>, or --from-active <new export dir>';
/** At most this many entries per list in the plain-text report, then "and N more". */
const SHOWN = 20;

class UsageError extends Error {}

interface Options { help: boolean; json: boolean; fromActive: boolean; dirs: string[] }

function parseOptions(argv: string[]): Options {
  let values: { help?: boolean; json?: boolean; 'from-active'?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv, strict: true, allowPositionals: true,
      options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, 'from-active': { type: 'boolean' } },
    }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  for (const dir of positionals) if (dir.trim() === '') throw new UsageError('an export folder cannot be empty');
  const fromActive = values['from-active'] === true;
  const want = fromActive ? 1 : 2;
  if (positionals.length !== want) {
    throw new UsageError(fromActive ? '--from-active takes one export folder' : 'give two export folders, the old then the new');
  }
  return { help: values.help === true, json: values.json === true, fromActive, dirs: positionals };
}

/** The `Old:`/`New:` header line for one export: its folder name (the export id, ruling R13) and headline numbers. */
function headerLine(label: string, dir: string, m: PackManifest, items: number): string {
  return `${label}:  ${basename(dir)}  ·  pack ${m.packVersion} · GregTech ${m.gtVersion} · ${items} items`;
}

/**
 * One list: a title with its count, then up to `SHOWN` entries indented by two, then "and N more". An empty list is a
 * single "none" line, so the report always says what it checked.
 */
function list(title: string, entries: readonly string[]): string[] {
  if (entries.length === 0) return [`${title}:  none`];
  const lines = [`${title} (${entries.length}):`, ...entries.slice(0, SHOWN).map((e) => `  ${e}`)];
  if (entries.length > SHOWN) lines.push(`  … and ${entries.length - SHOWN} more`);
  return lines;
}

/** The plain-text report: header, version/item lines, then one section per list. */
function render(a: Pack, b: Pack, dirA: string, dirB: string, diff: PackDiff): string[] {
  const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}`;
  const lines = [
    headerLine('Old', dirA, a.manifest, diff.items.from),
    headerLine('New', dirB, b.manifest, diff.items.to),
    '',
  ];
  if (diff.packVersion.from !== diff.packVersion.to) lines.push(`Pack version:  ${diff.packVersion.from} → ${diff.packVersion.to}`);
  if (diff.gtVersion.from !== diff.gtVersion.to) lines.push(`GregTech:      ${diff.gtVersion.from} → ${diff.gtVersion.to}`);
  lines.push(
    `Items:         ${diff.items.from} → ${diff.items.to}`,
    '',
    ...list('Mods added', diff.modsAdded.map((id) => `+ ${id} ${b.manifest.mods[id]}`)),
    ...list('Mods removed', diff.modsRemoved.map((id) => `- ${id}`)),
    ...list('Mods changed', diff.modsChanged.map((m) => `~ ${m.id}  ${m.from} → ${m.to}`)),
    ...list('Maps added', diff.mapsAdded.map((id) => `+ ${id}`)),
    ...list('Maps removed', diff.mapsRemoved.map((id) => `- ${id}`)),
    ...list('Maps with new recipe counts', diff.mapsRecipeCountChanged.map((m) => `~ ${m.id}  ${m.from} → ${m.to}  (${signed(m.delta)})`)),
    ...list('Machines added', diff.machinesAdded.map((id) => `+ ${id}`)),
    ...list('Machines removed', diff.machinesRemoved.map((id) => `- ${id}`)),
  );
  return lines;
}

/** The two export dirs to compare: the two given, or the active one and the given new one with `--from-active`. */
function resolveDirs(opts: Options): { dirA: string; dirB: string } {
  if (opts.fromActive) return { dirA: activeExportDir(loadConfig()), dirB: resolve(opts.dirs[0]!) };
  return { dirA: resolve(opts.dirs[0]!), dirB: resolve(opts.dirs[1]!) };
}

/** The pack of `dir`; rethrows the loader's damage as a load failure the caller turns into exit 1. */
async function loadExport(dir: string): Promise<Pack> {
  try {
    return await loadPack(dir);
  } catch (err) {
    if (err instanceof ExportFormatError) throw new LoadError(`Cannot load the export in ${dir}: ${err.message}`);
    throw err;
  }
}

/** An export that will not load; exit 1. */
class LoadError extends Error {}

export async function main(argv: string[]): Promise<number> {
  const fail = (message: string, code: number) => {
    process.stderr.write(`${message}\n`);
    return code;
  };
  let opts: Options;
  try {
    opts = parseOptions(argv);
  } catch (err) {
    if (err instanceof UsageError) return fail(`${err.message}\n${USAGE}`, 2);
    throw err;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let dirA: string;
  let dirB: string;
  try {
    ({ dirA, dirB } = resolveDirs(opts));
  } catch (err) {
    if (err instanceof NoActiveExportError || err instanceof ConfigError) return fail(err.message, 1);
    throw err;
  }
  let a: Pack;
  let b: Pack;
  try {
    a = await loadExport(dirA);
    b = await loadExport(dirB);
  } catch (err) {
    if (err instanceof LoadError) return fail(err.message, 1);
    throw err;
  }
  const diff = diffPacks(a, b);
  const text = opts.json ? `${JSON.stringify(diff, null, 2)}\n` : `${render(a, b, dirA, dirB, diff).join('\n')}\n`;
  process.stdout.write(text);
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
