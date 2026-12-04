// The pack uploads and the pack list of the Packs API (architecture §7, §11.56; task U1b): what the three kinds of
// upload are, the checks that make an uploaded folder a GTNH server folder and an uploaded dump a whole NEI dump, and
// what completing one does — an export job for a server folder, a dump moved into the pack in use, a dump made a pack of
// its own and switched to. The per-file work is the world upload's (`world/sources.ts`), aimed at a folder of its own.
//
// Uploading a server folder means running its jars and start arguments on this computer, so every route that takes an
// upload, completes one, cancels a job or switches packs answers 403 unless the password is on or the request came from
// this computer: `canUploadPacks` is that rule and `GET /api/packs` shares it, so the page can say it before anyone picks
// a folder (architecture §11.56). Normal auth applies on top, as on every other route.

import { randomUUID } from 'node:crypto';
import { existsSync, type Dirent } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type ExportJobStatus, type PackSummary, type PackUploadKind } from '../../shared/types/api.ts';
import type { AppContext } from '../app.ts';
import { configPath, exportDirFor, loadConfig, saveConfig, type AppConfig } from '../config.ts';
import { readLevelName } from '../export/configure.ts';
import { CLONE_EXCLUDE_PATTERNS, CLONE_EXCLUDES } from '../export/clone.ts';
import { EXPORT_FILES, EXPORT_FORMAT, EXPORT_FORMAT_V1, MARKER_OK, type ManifestFile } from '../pack/format.ts';
import { messageOf, loadPack } from '../pack/load.ts';
import { isNeiDumpDir } from '../pack/nei.ts';
import { NEI_DUMP_FORMAT, NEI_FILES, NEI_SUBDIR, type NeiManifest } from '../pack/nei-format.ts';
import {
  createUpload, isUploadId, markUploadComplete, storeUploadFile, uploadFilesDir, type UploadLimits, type UploadTarget,
} from '../world/sources.ts';

const MiB = 1024 ** 2;

/** The upload is not what its caller says it is, or this server does not know its id; the route answers with `status`. */
export class PackUploadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'PackUploadError';
    this.status = status;
  }
}

/**
 * The limits of a pack upload. A GTNH server folder is thousands of jars, assets and configs and some 15 GiB, and none of
 * those files is near `level.dat`'s size, so every file of it gets the region limit; the totals are the shape the world
 * upload metered by, so one meter reads both.
 */
export const PACK_UPLOAD_LIMITS: UploadLimits = { levelDat: 32 * MiB, region: 256 * MiB, files: 40_000, total: 16 * 1024 * MiB };

/**
 * Any path of the uploaded folder, in one canonical spelling: relative, no `.` or `..`, no backslash, no NUL, no leading
 * or empty segment, and bounded in size — so a stored path can only ever land inside the upload's own folder. The world
 * upload's `uploadKind` is the same rule for its two file kinds (architecture §11.11).
 */
function packPathProblem(rel: string): string {
  const bad = (why: string): string => `Not a path inside the upload: ${JSON.stringify(rel)}${why === '' ? '' : ` — ${why}`}`;
  if (rel === '') return bad('');
  if (rel.includes('\0')) return bad('');
  if (rel.includes('\\')) return bad('a backslash is not a separator here');
  if (rel.startsWith('/')) return bad('it is absolute');
  const parts = rel.split('/');
  if (parts.length > 32) return bad('deeper than 32 folders');
  if (rel.length > 1024) return bad('longer than 1024 characters');
  for (const part of parts) {
    if (part === '') return bad('an empty folder name');
    if (part === '.' || part === '..') return bad('it names a folder above the upload');
    if (part.length > 240) return bad('a name longer than 240 characters');
  }
  return '';
}

/** A GTNH server folder a member uploaded: `data/servers/<id>/`, holding the folder's own paths (task U1b). */
export const SERVER_UPLOADS: UploadTarget = {
  dirOf: (dataDir, uploadId) => resolve(dataDir, 'servers', uploadId),
  filesSub: '',
  reject: packPathProblem,
  fileLimit: (_rel, limits) => limits.region,
};

/** An NEI dump a member uploaded: `data/dumps/<id>/files/`, the six files of one dump (task U1b). */
export const DUMP_UPLOADS: UploadTarget = {
  dirOf: (dataDir, uploadId) => resolve(dataDir, 'dumps', uploadId),
  filesSub: 'files',
  reject: packPathProblem,
  fileLimit: (_rel, limits) => limits.region,
};

// ---- Which upload is which kind ----

/**
 * An upload's kind, kept in `data/pack-uploads/<id>.json` and not in the upload's own folder: the id alone has to say
 * where its files are, and that is what the kind decides.
 */
interface PackUploadRecord { kind: PackUploadKind; createdAt: string }

const KINDS: readonly number[] = Object.values(PACK_UPLOAD_KIND);

const recordDir = (dataDir: string): string => resolve(dataDir, 'pack-uploads');
const recordPathOf = (dataDir: string, uploadId: string): string => join(recordDir(dataDir), `${uploadId}.json`);

const targetOf = (kind: PackUploadKind): UploadTarget => (kind === PACK_UPLOAD_KIND.SERVER ? SERVER_UPLOADS : DUMP_UPLOADS);

async function readRecord(dataDir: string, uploadId: string): Promise<PackUploadRecord | null> {
  if (!isUploadId(uploadId)) return null;
  const rec = await readJsonOf(recordPathOf(dataDir, uploadId));
  return isRecord(rec) && KINDS.includes(rec.kind as number) ? (rec as unknown as PackUploadRecord) : null;
}

/** An upload's kind and where its files are; 404 for an id this server did not hand out. */
async function openPackUpload(cfg: AppConfig, uploadId: string): Promise<{ kind: PackUploadKind; at: UploadTarget; filesDir: string }> {
  const rec = await readRecord(cfg.dataDir, uploadId);
  if (rec === null) throw new PackUploadError(404, 'Unknown upload');
  const at = targetOf(rec.kind);
  return { kind: rec.kind, at, filesDir: uploadFilesDir(at, cfg.dataDir, uploadId) };
}

/** Opens an upload of `kind` and answers the id its bytes are sent against. */
export async function createPackUpload(cfg: AppConfig, kind: PackUploadKind, by: string | null): Promise<string> {
  const uploadId = await createUpload(cfg.dataDir, by, targetOf(kind));
  await mkdir(recordDir(cfg.dataDir), { recursive: true });
  const rec: PackUploadRecord = { kind, createdAt: new Date().toISOString() };
  await writeFile(recordPathOf(cfg.dataDir, uploadId), JSON.stringify(rec));
  return uploadId;
}

// ---- Who may upload ----

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const IPV4_MAPPED = '::ffff:';

/**
 * Whether `ip` is this computer: IPv4 loopback, IPv6 loopback, and an IPv4 address written in the IPv6 form a dual-stack
 * socket reports. `''` (a Unix socket, no peer address) is not: nobody can tell where such a request came from.
 */
export function isLoopbackAddress(ip: string): boolean {
  const a = ip.startsWith(IPV4_MAPPED) ? ip.slice(IPV4_MAPPED.length) : ip;
  return a === '::1' || LOOPBACK_V4.test(a);
}

/**
 * Whether this visitor may hand this computer a server folder to run: the password is on (so the group has said that
 * logging in means trust) or the request came in over a loopback address, which only a process on this computer has.
 */
export function canUploadPacks(cfg: AppConfig, ip: string): boolean {
  return cfg.requirePassword || isLoopbackAddress(ip);
}

/** The words the Packs page shows for a 403; the client's copy of them is in `client/views/PacksPage.tsx`. */
export const PACK_UPLOAD_DENIED = 'Uploading is only allowed from this computer, or once a password is set (npm run set-password).';
export const PACK_CHANGE_DENIED = 'Changing packs is only allowed from this computer, or once a password is set (npm run set-password).';

// ---- One file of an upload ----

/** The top-level names `cloneServer` leaves out, so an uploaded folder loses the same things (export-mod.md §5.1). */
const JUNK_NAMES: ReadonlySet<string> = new Set(CLONE_EXCLUDES.map((name) => name.toLowerCase()));
/** A server folder's own world zips and dated world copies: `World-2.9.0.zip`, `world_2026-12-04`. */
const WORLD_ZIP = /^world.*\.zip$/i;
const WORLD_COPY = /^world_/i;

async function isFolder(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() === true;
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() === true;
}

/**
 * Whether a file of a server folder upload is under one of the things the export leaves out: the world, its backups,
 * logs, player files, per-world mod data, the world zips and the looping start scripts — and the world folder named by
 * the upload's own `server.properties`, as `cloneServer` skips it in a folder on disk. The upload is a folder walk, so
 * the whole tree under such a top-level name goes, not only a file named exactly that.
 */
export async function isServerJunk(filesDir: string, rel: string): Promise<boolean> {
  const top = rel.slice(0, rel.includes('/') ? rel.indexOf('/') : rel.length).toLowerCase();
  if (JUNK_NAMES.has(top) || WORLD_ZIP.test(top) || WORLD_COPY.test(top)) return true;
  const text = await readFile(join(filesDir, 'server.properties'), 'utf8').catch(() => null);
  return text !== null && readLevelName(text).toLowerCase() === top;
}

async function drain(body: Readable): Promise<void> {
  for await (const _chunk of body) { /* the bytes of a dropped file are read and forgotten */ }
}

/**
 * Stores one file of a pack upload, with the pack limits. A file of a server folder upload that is one of the things the
 * export leaves out is dropped, not refused: the browser walks the whole folder and cannot skip them, and having them on
 * disk would only waste the space the export clone is made in.
 */
export async function storePackFile(
  cfg: AppConfig, uploadId: string, rel: string, body: Readable, declaredLength: number | null,
): Promise<void> {
  const { kind, at, filesDir } = await openPackUpload(cfg, uploadId);
  if (kind === PACK_UPLOAD_KIND.SERVER && (await isServerJunk(filesDir, rel))) {
    await drain(body);   // the request body has to be read before the answer can go out
    return;
  }
  await storeUploadFile(cfg.dataDir, uploadId, rel, body, declaredLength, PACK_UPLOAD_LIMITS, at);
}

// ---- Completing an upload ----

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

async function readJsonOf(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * The manifest of a whole dump in `dir`, 400 naming what it lacks: a manifest of the dump format, and every file the
 * dump format lists. Line by line the dump is checked when it loads (task N2), which is why a merge loads it before it
 * replaces anything.
 */
async function checkDump(dir: string): Promise<NeiManifest> {
  const raw = await readJsonOf(join(dir, NEI_FILES.manifest));
  const manifest = raw as NeiManifest | null;
  if (!isRecord(raw) || raw.format !== NEI_DUMP_FORMAT || typeof manifest?.dumpId !== 'string' || manifest.dumpId === '') {
    throw new PackUploadError(400, `Not an NEI dump: no ${NEI_FILES.manifest} of format ${NEI_DUMP_FORMAT} in ${dir}.`);
  }
  const missing: string[] = [];
  for (const key of Object.keys(NEI_FILES) as (keyof typeof NEI_FILES)[]) {
    if (key !== 'manifest' && !(await isFile(join(dir, NEI_FILES[key])))) missing.push(NEI_FILES[key]);
  }
  if (missing.length > 0) {
    throw new PackUploadError(400, `Not a complete NEI dump: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing.`);
  }
  return manifest;
}

/** Every file of `from` under `to`, as plain files and folders; a link or socket is not stored, so none can appear. */
async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) await copyTree(src, dst);
    else if (entry.isFile()) await copyFile(src, dst);
  }
}

/**
 * Loads the pack the export `exportDir` would be with `neiDir` as its dump: a folder of links to the export's own files
 * with `neiDir` in its `nei/`. `rm` takes a link and leaves what it points at, so the dump is tried against the real
 * export — its manifest, its items, its recipes — before one byte of the export is replaced.
 */
async function loadsIntoExport(exportDir: string, neiDir: string): Promise<void> {
  const copy = join(resolve(exportDir, '..'), `.nei-check-${randomUUID()}`);
  await mkdir(copy);
  try {
    for (const entry of await readdir(exportDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name !== NEI_SUBDIR) await symlink(join(exportDir, entry.name), join(copy, entry.name));
    }
    await symlink(neiDir, join(copy, NEI_SUBDIR));
    await loadPack(copy);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

/** A dump upload runs while its request runs and is over when the answer goes out; the page follows it as a finished job. */
const MAX_DUMP_JOBS = 50;
const dumpJobs = new Map<string, ExportJobStatus>();

const dumpJobId = (uploadId: string): string => `dump_${uploadId}`;

function finishedDumpJob(uploadId: string, kind: PackUploadKind, exportId: string, log: string[]): ExportJobStatus {
  const status: ExportJobStatus = {
    jobId: dumpJobId(uploadId), kind, state: EXPORT_JOB_STATE.DONE, startedAt: new Date().toISOString(),
    log, exportId, issues: [],
  };
  dumpJobs.set(status.jobId, status);
  while (dumpJobs.size > MAX_DUMP_JOBS) dumpJobs.delete(dumpJobs.keys().next().value as string);
  return status;
}

/**
 * Completes a pack upload and answers the job the page follows: a server folder starts an export job (`ExportJobs`,
 * which activates its export when it finishes), an NEI dump merge replaces the dump of the pack in use, and a dump of
 * its own becomes a pack and is switched to. The last two finish inside the call, so their job is already at its end.
 */
export async function completePackUpload(app: AppContext, uploadId: string): Promise<ExportJobStatus> {
  const { kind, at, filesDir } = await openPackUpload(app.config, uploadId);
  await markUploadComplete(at, app.config.dataDir, uploadId);
  if (kind === PACK_UPLOAD_KIND.SERVER) return startServerExport(app, filesDir);
  if (kind === PACK_UPLOAD_KIND.NEI_MERGE) return mergeDump(app, filesDir, uploadId);
  return standaloneDump(app, filesDir, uploadId);
}

/**
 * Queues the uploaded server folder as an export job, as the CLI export does with a folder on disk: `ExportJobs` clones
 * it under `.local/`, runs the exporter in it and activates what it writes. `mods/` and `server.properties` are checked
 * here so the job's log does not have to be the first place a member reads they are missing.
 */
async function startServerExport(app: AppContext, serverFolder: string): Promise<ExportJobStatus> {
  if (!(await isFolder(join(serverFolder, 'mods')))) {
    throw new PackUploadError(400, 'The upload is not a GTNH server folder: it has no mods folder.');
  }
  if (!(await isFile(join(serverFolder, 'server.properties')))) {
    throw new PackUploadError(400, 'The upload is not a GTNH server folder: it has no server.properties.');
  }
  const jobId = app.exportJobs.start(serverFolder, PACK_UPLOAD_KIND.SERVER);
  const status = app.exportJobs.status(jobId);
  if (status === null) throw new PackUploadError(500, `The export job ${jobId} does not list itself.`);
  return status;
}

/**
 * Moves an uploaded dump into the pack in use as its `nei/`, replacing the dump that was there. The new dump is loaded
 * against the export first (`loadsIntoExport`), so a dump that does not fit — an item id the export does not know, a
 * manifest of another format — leaves the pack and its old dump exactly as they were.
 */
async function mergeDump(app: AppContext, dumpDir: string, uploadId: string): Promise<ExportJobStatus> {
  const cfg = app.config;
  await checkDump(dumpDir);
  const exportId = cfg.activeExportId;
  if (exportId === null) {
    throw new PackUploadError(400,
      'There is no pack in use to add a dump to. Upload a server folder first, or send the dump as a pack of its own.');
  }
  const exportDir = exportDirFor(cfg, exportId);
  if (!(await isFolder(exportDir))) throw new PackUploadError(400, `The pack in use (${exportId}) is not in ${exportDir}.`);

  const staged = join(exportDir, `.nei-staging-${uploadId}`);
  await rm(staged, { recursive: true, force: true });
  await copyTree(dumpDir, staged);
  try {
    await loadsIntoExport(exportDir, staged);
  } catch (err) {
    await rm(staged, { recursive: true, force: true });
    throw new PackUploadError(400, `The dump does not load into the pack in use (${exportId}): ${messageOf(err)}`);
  }

  const target = join(exportDir, NEI_SUBDIR);
  const retired = join(exportDir, `.nei-old-${uploadId}`);
  const replacing = await isFolder(target);
  await rm(retired, { recursive: true, force: true });
  if (replacing) await rename(target, retired);
  try {
    await rename(staged, target);
  } catch (err) {
    if (replacing) await rename(retired, target).catch(() => {});
    throw err;
  }
  if (replacing) await rm(retired, { recursive: true, force: true });
  app.reloadPack();
  app.services.assetsReset?.();
  return finishedDumpJob(uploadId, PACK_UPLOAD_KIND.NEI_MERGE, exportId, [`added the dump to the pack in use (${exportId})`]);
}

/** An upload id as a pack folder name: the dump's own id, of the characters a folder name takes. */
function safeExportIdOf(dumpId: string): string {
  const cleaned = dumpId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 80);
  return `nei_${cleaned === '' ? 'dump' : cleaned}`;
}

/** `nei_<dumpId>`, with `-1`, `-2`, … when that folder is taken: a dump taken twice stays two packs. */
async function standaloneExportId(cfg: AppConfig, dumpId: string): Promise<string> {
  const base = safeExportIdOf(dumpId);
  for (let n = 0; n < 1000; n++) {
    const exportId = n === 0 ? base : `${base}-${n}`;
    if ((await stat(exportDirFor(cfg, exportId)).catch(() => null)) === null) return exportId;
  }
  throw new PackUploadError(409, `There are already a thousand packs named ${base}.`);
}

/**
 * Makes an uploaded dump a pack of its own in `data/export/nei_<dumpId>/` and switches to it, for a group that wants the
 * NEI recipes of a client without the server folder they did not send. It is loaded where it was uploaded first, so a
 * dump that does not load leaves no half pack behind and the pack in use unchanged.
 */
async function standaloneDump(app: AppContext, dumpDir: string, uploadId: string): Promise<ExportJobStatus> {
  const manifest = await checkDump(dumpDir);
  try {
    await loadPack(dumpDir);   // as a pack of its own: `pack/load.ts` reads a dump folder with no export in it (task N2)
  } catch (err) {
    throw new PackUploadError(400, `The dump does not load: ${messageOf(err)}`);
  }
  const exportId = await standaloneExportId(app.config, manifest.dumpId);
  const dir = exportDirFor(app.config, exportId);
  await copyTree(dumpDir, dir);
  await activatePack(app, exportId);
  return finishedDumpJob(uploadId, PACK_UPLOAD_KIND.NEI_STANDALONE, exportId, [`the dump is a pack of its own: ${exportId}`]);
}

// ---- Jobs and switching packs ----

/**
 * The status of a job: an export job of this server (`ExportJobs`) first, then a dump upload, whose job lives here
 * because a dump is worked inside its own request. Null for an id this server has not seen.
 */
export function packJobStatus(app: AppContext, jobId: string): ExportJobStatus | null {
  return app.exportJobs.status(jobId) ?? dumpJobs.get(jobId) ?? null;
}

/** `cancelled` stopped a queued or running job, `finished` names one that is over, `unknown` an id this server has not seen. */
export type PackJobCancel = 'cancelled' | 'finished' | 'unknown';

export function cancelPackJob(app: AppContext, jobId: string): PackJobCancel {
  if (app.exportJobs.cancel(jobId)) return 'cancelled';
  return app.exportJobs.status(jobId) !== null || dumpJobs.has(jobId) ? 'finished' : 'unknown';
}

/**
 * Makes the pack `exportId` the one the planner runs on: `data/config.json` and the config the server reads both change,
 * the pack reloads and the assets drop the folder they cached — as a finished export job activates its export (U1a), for
 * a group that wants yesterday's pack back for an hour. A pack is an export that finished (`EXPORT_OK`) or a dump.
 */
export async function activatePack(app: AppContext, exportId: string): Promise<void> {
  const dir = exportDirFor(app.config, exportId);   // `ConfigError` for an id that is not a folder name
  if (!(await isFolder(dir))) throw new PackUploadError(404, `There is no pack ${exportId} in ${dir}.`);
  if (!(existsSync(join(dir, MARKER_OK)) || (await isNeiDumpDir(dir)))) {
    throw new PackUploadError(409, `${dir} is not a pack: it has no ${MARKER_OK} and no NEI manifest.`);
  }
  const file = configPath();
  const cfg: AppConfig = { ...loadConfig(file), activeExportId: exportId };
  saveConfig(cfg, file);
  Object.assign(app.config, cfg);   // `app.pack()` reloads when `activeExportId` changes (app.ts)
  app.reloadPack();
  app.services.assetsReset?.();
}

// ---- The pack list ----

const EXPORT_FORMATS: readonly unknown[] = [EXPORT_FORMAT, EXPORT_FORMAT_V1];

const countOf = (counts: unknown, key: string): number => {
  const n = isRecord(counts) ? counts[key] : undefined;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

const modCountOf = (mods: unknown): number => (isRecord(mods) ? Object.keys(mods).length : 0);

/** What the dump in `<dir>/nei/` adds, from its manifest; null when the export has none. */
async function neiOf(dir: string): Promise<PackSummary['nei']> {
  const manifest = await readJsonOf(join(dir, NEI_SUBDIR, NEI_FILES.manifest));
  if (!isRecord(manifest) || manifest.format !== NEI_DUMP_FORMAT || typeof manifest.dumpId !== 'string') return null;
  return {
    dumpId: manifest.dumpId,
    handlers: countOf(manifest.counts, 'handlers'),
    recipes: countOf(manifest.counts, 'recipes'),
  };
}

function exportSummary(exportId: string, active: boolean, manifest: ManifestFile, nei: PackSummary['nei']): PackSummary {
  const counts = manifest.counts;
  const recipes = ['recipesGt', 'recipesCrafting', 'recipesFurnace', 'recipesAssemblyLine']
    .reduce((sum, key) => sum + countOf(counts, key), 0) + (nei?.recipes ?? 0);
  return {
    exportId, active, packVersion: manifest.packVersion, gtVersion: manifest.gtVersion, exportedAt: manifest.exportedAt,
    mods: modCountOf(manifest.mods), recipes, nei, standalone: false,
  };
}

function neiSummary(exportId: string, active: boolean, manifest: NeiManifest): PackSummary {
  const recipes = countOf(manifest.counts, 'recipes');
  return {
    exportId, active, packVersion: `NEI ${manifest.dumpId}`, gtVersion: manifest.gtVersion ?? 'none',
    exportedAt: manifest.dumpedAt, mods: modCountOf(manifest.mods), recipes,
    nei: { dumpId: manifest.dumpId, handlers: countOf(manifest.counts, 'handlers'), recipes }, standalone: true,
  };
}

/**
 * Every pack in `<dataDir>/export`, newest first: a folder whose manifest says an export and that has `EXPORT_OK`, and a
 * folder whose manifest is an NEI dump (a pack of its own, task N2). Manifests only — the page lists a hundred packs
 * without loading one — and a folder with a broken or unknown manifest is not a pack.
 */
export async function listPacks(cfg: AppConfig): Promise<PackSummary[]> {
  const dir = resolve(cfg.dataDir, 'export');
  const entries: Dirent[] = await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
  const packs: PackSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const packDir = join(dir, entry.name);
    const manifest = await readJsonOf(join(packDir, EXPORT_FILES.manifest));
    const active = entry.name === cfg.activeExportId;
    if (isRecord(manifest) && manifest.format === NEI_DUMP_FORMAT) {
      packs.push(neiSummary(entry.name, active, manifest as unknown as NeiManifest));
      continue;
    }
    if (isRecord(manifest) && EXPORT_FORMATS.includes(manifest.format) && existsSync(join(packDir, MARKER_OK))) {
      packs.push(exportSummary(entry.name, active, manifest as unknown as ManifestFile, await neiOf(packDir)));
    }
  }
  return packs.sort((a, b) => (a.exportedAt === b.exportedAt
    ? (a.exportId < b.exportId ? 1 : -1)
    : a.exportedAt < b.exportedAt ? 1 : -1));
}
