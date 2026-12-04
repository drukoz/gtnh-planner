// The export as a library (U1a): the steps `npm run export` runs, from the lock to the activated export, so the running
// planner can make one itself as a background job (`jobs.ts`) instead of only through a terminal. Nothing here prints,
// exits or touches `process`: every line the CLI used to write goes to `hooks.onLog` (the warnings it sent to stderr to
// `hooks.onError`), every step to `hooks.onState`, and an aborted signal stops the export server copy (run.ts) and ends
// the run with the interrupted code. The CLI (`cli/export.ts`) turns the lines into stdout and the codes into an exit
// code; a job turns them into a status.
//
// The steps (export-mod.md §5, §7): the server folder from the request or the settings, the export lock, the exporter
// jar, a free port, a new export folder, an APFS clone of the server folder (never the folder itself) configured as a
// private export server, the export run, its checks against the export that is active now, the activation, the texture
// extraction a configured client jar makes possible, and the clone's removal.

import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { exportDirFor, loadConfig, saveConfig, type AppConfig } from '../config.ts';
import { cloneServer } from './clone.ts';
import {
  EXPORT_PROPERTIES, configureClone, detectPackVersion, findStartScript, makeExportId, readStartArgs,
} from './configure.ts';
import { EXPORT_TIMEOUT_MS, LockHeldError, acquireLock, assertPortFree, exportJvmArgs, runExport, type RunResult } from './run.ts';
import { exportFailureLines, validateExport, type ValidationReport } from './validate.ts';
import { clientJarOf, extractAssetsFor } from '../cli/extract-assets.ts';
import type { Pack } from '../../shared/types/pack.ts';
import { loadPack } from '../pack/load.ts';
import { MARKER_OK } from '../pack/format.ts';
import { EXPORT_JOB_STATE, type ExportJobState } from '../../shared/types/api.ts';

/** The codes the export CLI exits with; every pipeline failure carries the one it would have printed. */
export const EXPORT_CODE = { FAILED: 1, USAGE: 2, INTERRUPTED: 130 } as const;

/** A step of the export failed; the CLI prints the message and exits with `code`. */
export class ExportPipelineError extends Error {
  /** The exit code of the CLI that prints this message. */
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = 'ExportPipelineError';
    this.code = code;
  }
}

/** The export finished but failed its checks, so it was not activated. The report is what the UI shows as `issues`. */
export class ExportCheckError extends ExportPipelineError {
  readonly report: ValidationReport;

  constructor(message: string, report: ValidationReport) {
    super(message, EXPORT_CODE.FAILED);
    this.name = 'ExportCheckError';
    this.report = report;
  }
}

/** The export copy's own address, as its server.properties sets it (25566 on 127.0.0.1). */
export const EXPORT_PORT = Number(EXPORT_PROPERTIES['server-port']);
export const EXPORT_HOST = EXPORT_PROPERTIES['server-ip']!;
/** The clone and the lock, both under `.local/` of the working directory (the repo root). */
export const CLONE_DIR = '.local/export-server';
export const LOCK_FILE = '.local/export.lock';
const GRADLE_HOME = '.local/gradle-home';
const EXPORTER_DIR = 'exporter-mod';
/** The run's own log inside the export folder: the server copy's output, and a job's lines after it. */
export const RUN_LOG = 'export-run.log';
const NO_SERVER = 'Tell me where your GTNH server folder is once: npm run export -- --server "<path>"';

/** Everything the steps read; the CLI's flags, the fields of an export job's request. */
export interface ExportPipelineOptions {
  /** The settings read at start: `dataDir`, `serverFolder`, `clientJar`. */
  config: AppConfig;
  /** The server folder (`--server`); the settings' `serverFolder` when null. */
  server: string | null;
  /** The pack version; detected from the server folder's name when absent. */
  packVersion?: string;
  /** The exporter jar; `./gradlew assemble` builds it from `exporter-mod/` when absent. */
  jar?: string;
  /** The java the export copy runs on; a path is made absolute, because the JVM starts in the clone. */
  java: string;
  /** No `EXPORT_OK` after this many minutes stops the copy. */
  timeoutMin: number;
  /** Leave the clone in `.local/export-server` when it ends (`--keep-clone`). */
  keepClone: boolean;
  /** Export sections the copy skips (`--skip-sections`). */
  skipSections: readonly string[];
  /** `data/config.json`, reread when the new export is activated (default `configPath()`). */
  configFile?: string;
  /** The export lock (default `.local/export.lock` of the working directory). */
  lockFile?: string;
}

/** Where the steps report to. The two required hooks are the lines and the states; the rest are for a caller that
 *  wants the stderr lines apart, the clone and export folders, the exporter build's output, or the settings writes. */
export interface ExportPipelineHooks {
  /** The step the run entered (`EXPORT_JOB_STATE`); the job shows it as its state. */
  onState: (state: ExportJobState) => void;
  /** A line the CLI would print to stdout. */
  onLog: (line: string) => void;
  /** A line the CLI would print to stderr (default: `onLog`). */
  onError?: (line: string) => void;
  /** The folder of the new export, as soon as it is made; a job keeps its log lines in `RUN_LOG` there. */
  onExportDir?: (dir: string) => void;
  /** The clone of the server folder, as soon as it exists; the run removes it again on the way out. */
  onClone?: (dir: string) => void;
  /** The exporter build's own output: piped here when given, straight to the terminal (the CLI) when not. */
  onBuildLine?: (line: string) => void;
  /** How the settings are written (default `saveConfig`); a job updates the in-memory config through it too. */
  saveConfig?: (cfg: AppConfig) => void;
  /** Aborting stops the export server copy and ends the run interrupted. */
  signal?: AbortSignal;
}

export interface ExportPipelineResult {
  exportId: string;
  report: ValidationReport;
}

const isFolder = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** An interrupt that arrives before the last checkpoint keeps the previous export active. */
function checkInterrupted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ExportPipelineError('Interrupted.', EXPORT_CODE.INTERRUPTED);
}

/** Step 1: the server folder from the request (remembered in the settings) or from the settings. */
function serverFolderOf(
  opts: ExportPipelineOptions, cfg: AppConfig, log: (line: string) => void, save: (cfg: AppConfig) => void,
): { folder: string; cfg: AppConfig } {
  const given = opts.server ?? cfg.serverFolder;
  if (given === null) throw new ExportPipelineError(NO_SERVER, EXPORT_CODE.USAGE);
  const folder = resolve(given);
  if (!isFolder(folder)) {
    throw new ExportPipelineError(`The server folder ${folder} does not exist or is not a folder. ${NO_SERVER}`, EXPORT_CODE.USAGE);
  }
  if (opts.server === undefined || opts.server === null || cfg.serverFolder === folder) {
    log(`Server folder: ${folder}`);
    return { folder, cfg };
  }
  const saved = { ...cfg, serverFolder: folder };
  save(saved);
  log(`Server folder: ${folder} (remembered for the next export)`);
  return { folder, cfg: saved };
}

function packageVersion(): string {
  const file = resolve('package.json');
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
  } catch (err) {
    throw new ExportPipelineError(`cannot read the version from ${file} (${messageOf(err)}); `
      + 'run the export from the repo root or pass --jar', EXPORT_CODE.USAGE);
  }
  if (typeof version !== 'string' || !/^[\w.+-]+$/.test(version)) {
    throw new ExportPipelineError(`${file} has no usable version`, EXPORT_CODE.USAGE);
  }
  return version;
}

/** `./gradlew assemble` in exporter-mod with the repo's own Gradle home; the terminal sees it, a job gets its lines. */
function buildExporter(version: string, o: { signal?: AbortSignal; onBuildLine?: (line: string) => void }): Promise<void> {
  const cwd = resolve(EXPORTER_DIR);
  if (!isFile(join(cwd, 'gradlew'))) {
    return Promise.reject(new ExportPipelineError(
      `${cwd}/gradlew is missing; run the export from the repo root or pass --jar`, EXPORT_CODE.USAGE,
    ));
  }
  const piping = o.onBuildLine !== undefined;
  return new Promise((done, fail) => {
    const child = spawn('./gradlew', ['assemble'], {
      cwd, env: { ...process.env, GRADLE_USER_HOME: resolve(GRADLE_HOME), VERSION: version },
      stdio: piping ? 'pipe' : 'inherit', signal: o.signal,
    });
    if (piping) {
      // Gradle writes its progress with carriage returns; every chunk becomes log lines, split on both endings.
      for (const stream of [child.stdout, child.stderr]) {
        stream?.setEncoding('utf8').on('data', (chunk: string) => {
          for (const line of chunk.split(/[\r\n]+/)) if (line !== '') o.onBuildLine!(line);
        });
      }
    }
    child.once('error', (err) => {
      fail(o.signal?.aborted
        ? new ExportPipelineError('Interrupted during the exporter build.', EXPORT_CODE.INTERRUPTED)
        : new ExportPipelineError(`could not run ./gradlew in ${cwd}: ${err.message}`, EXPORT_CODE.FAILED));
    });
    child.once('exit', (code, sig) => {
      if (code === 0) done();
      else fail(new ExportPipelineError(
        `the exporter build failed (${code === null ? `signal ${sig}` : `exit code ${code}`}); see the Gradle output above`,
        EXPORT_CODE.FAILED,
      ));
    });
  });
}

/** Step 3: `--jar`, else the jar `./gradlew assemble` builds for the package version. */
async function exporterJar(opts: ExportPipelineOptions, hooks: ExportPipelineHooks, log: (line: string) => void): Promise<string> {
  if (opts.jar !== undefined) {
    const jar = resolve(opts.jar);
    if (!isFile(jar)) throw new ExportPipelineError(`--jar ${jar} is not a file`, EXPORT_CODE.USAGE);
    log(`Exporter jar: ${jar}`);
    return jar;
  }
  const version = packageVersion();
  const jar = resolve(EXPORTER_DIR, 'build', 'libs', `gtnhplannerexport-${version}.jar`);
  log(`Building the exporter jar ${jar} (./gradlew assemble, VERSION=${version})`);
  await buildExporter(version, { signal: hooks.signal, onBuildLine: hooks.onBuildLine });
  if (!isFile(jar)) throw new ExportPipelineError(`the exporter build finished, but ${jar} is missing`, EXPORT_CODE.FAILED);
  return jar;
}

/** Step 5: a new, empty export folder named by the pack version and the time. */
async function newExportDir(
  cfg: AppConfig, serverFolder: string, opts: ExportPipelineOptions, log: (line: string) => void,
): Promise<{ exportId: string; exportDir: string; packVersion: string }> {
  const packVersion = opts.packVersion ?? detectPackVersion(serverFolder) ?? 'unknown';
  const exportId = makeExportId(packVersion, new Date());
  const exportDir = exportDirFor(cfg, exportId);
  await mkdir(dirname(exportDir), { recursive: true });
  try {
    await mkdir(exportDir);   // not recursive: an existing folder is an error, so an older export is never written into
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new ExportPipelineError(`${exportDir} already exists; run the export again in a second`, EXPORT_CODE.FAILED);
  }
  log(`Export ${exportId} (pack version ${packVersion}) goes to ${exportDir}`);
  return { exportId, exportDir, packVersion };
}

/** Step 8: why the run did not produce a usable export, with the end of its log. */
async function runFailure(
  r: RunResult, o: { exportDir: string; logFile: string; timeoutMin: number; interrupted: boolean },
): Promise<ExportPipelineError> {
  const lines: string[] = [];
  if (o.interrupted || r.aborted) lines.push('Interrupted: the export server copy was stopped.');
  else if (r.timedOut) lines.push(`No ${MARKER_OK} after ${o.timeoutMin} minutes: the export server copy was stopped.`);
  else if (r.marker === 'EXPORT_FAILED') {
    lines.push('The exporter failed:', ...((await exportFailureLines(o.exportDir)) ?? []).map((line) => `  ${line}`));
  } else {
    const stop = r.exitCode === null ? 'ended by a signal' : `exit code ${r.exitCode}`;
    lines.push(`The export server copy stopped without finishing the export (${stop}).`);
  }
  if (r.logTail !== '') lines.push(`Last lines of ${o.logFile}:`, r.logTail);
  return new ExportPipelineError(lines.join('\n'), o.interrupted || r.aborted ? EXPORT_CODE.INTERRUPTED : EXPORT_CODE.FAILED);
}

/**
 * Step 11 (U1a): the textures of the server folder's mod jars and of the configured client jar, so a new export brings
 * its textures with it. Without a client jar the step is skipped and says so; a jar that cannot be read and a failed
 * extraction only lose this run's textures, as `npm run extract-assets` has always kept the previous ones in place.
 */
async function extractTextures(
  serverFolder: string, cfg: AppConfig, hooks: ExportPipelineHooks, log: (line: string) => void, warn: (line: string) => void,
): Promise<void> {
  hooks.onState(EXPORT_JOB_STATE.TEXTURES);
  const clientJar = clientJarOf(cfg);
  if (clientJar === null) {
    log('Textures: no Minecraft 1.7.10 client jar in the settings (clientJar), so they are not extracted; '
      + 'the previous ones stay in place');
    return;
  }
  log(`Extracting the textures of ${serverFolder}'s mod jars and of the client jar ${clientJar}`);
  const code = await extractAssetsFor(
    { server: serverFolder, clientJar: null, noClient: false, instance: null, noPacks: false },
    { config: cfg, out: log, err: warn },
  );
  if (code !== 0) warn(`Textures: the extraction ended with exit code ${code}; the previous textures are still in place.`);
}

/**
 * The export that is active now, loaded so the checks can compare the new one with it (V2b); null when none is active.
 * One that cannot be loaded is ignored, with the reason logged: the new export is then judged on its own, not compared
 * with numbers of a pack version.
 */
async function previousExport(opts: ExportPipelineOptions, log: (line: string) => void): Promise<Pack | null> {
  const cfg = loadConfig(opts.configFile);   // reread, so an export activated elsewhere is the one compared with
  const { activeExportId } = cfg;
  if (activeExportId === null) return null;
  try {
    const pack = await loadPack(exportDirFor(cfg, activeExportId));
    log(`The checks compare with the active export ${activeExportId}`);
    return pack;
  } catch (err) {
    log(`The active export ${activeExportId} does not load (${messageOf(err)}); it is not compared with`);
    return null;
  }
}

/** Steps 3–11, with the lock held. Returns once the new export is active; throws for every other outcome. */
async function exportAndActivate(
  opts: ExportPipelineOptions, cfg: AppConfig, serverFolder: string, hooks: ExportPipelineHooks,
  log: (line: string) => void, warn: (line: string) => void, save: (cfg: AppConfig) => void,
): Promise<ExportPipelineResult> {
  const signal = hooks.signal;
  hooks.onState(EXPORT_JOB_STATE.CLONING);   // the jar build, the port check and the clone
  const jar = await exporterJar(opts, hooks, log);
  checkInterrupted(signal);

  await assertPortFree(EXPORT_PORT, EXPORT_HOST);   // before anything is cloned
  log(`Port ${EXPORT_PORT} on ${EXPORT_HOST} is free`);

  const { exportId, exportDir, packVersion } = await newExportDir(cfg, serverFolder, opts, log);
  hooks.onExportDir?.(exportDir);
  checkInterrupted(signal);

  log(`Cloning the server folder into ${CLONE_DIR} (no world, backups, logs or player files)`);
  const clone = (await cloneServer({ source: serverFolder, target: resolve(CLONE_DIR), root: process.cwd() })).target;
  hooks.onClone?.(clone);
  await configureClone(clone, { jar });
  checkInterrupted(signal);

  const startArgs = readStartArgs(readFileSync(findStartScript(serverFolder), 'utf8'));   // the server folder's own script
  const args = exportJvmArgs(startArgs, { exportDir, packVersion, skipSections: opts.skipSections });
  const logFile = join(exportDir, RUN_LOG);
  hooks.onState(EXPORT_JOB_STATE.EXPORTING);
  log(`Running the export server copy on ${EXPORT_HOST}:${EXPORT_PORT} (stopped after ${opts.timeoutMin} min `
    + `without ${MARKER_OK}; log ${logFile})`);
  const result = await runExport({
    cloneDir: clone, java: opts.java, args, exportDir, logFile, timeoutMs: opts.timeoutMin * 60_000, signal,
  });
  // An interrupt that arrived while the copy was being stopped for another reason still counts as an interrupt.
  if (!result.ok || signal?.aborted) {
    throw await runFailure(result, { exportDir, logFile, timeoutMin: opts.timeoutMin, interrupted: signal?.aborted === true });
  }
  const late = result.killedAfterMarker ? ' (the copy did not exit by itself and was stopped)' : '';
  log(`Exported in ${Math.round(result.durationMs / 1000)} s${late}`);

  hooks.onState(EXPORT_JOB_STATE.CHECKING);
  const previous = await previousExport(opts, log);   // the export that is active now, so the checks compare with it
  const report = await validateExport(exportDir, { previous });
  const errors = report.issues.filter((i) => i.level === 'error').length;
  const warnings = report.issues.length - errors;
  log(`Checks: ${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}`);
  for (const issue of report.issues) log(`${issue.level} ${issue.code}: ${issue.text}`);
  if (!report.ok) throw new ExportCheckError(`The export in ${exportDir} failed its checks and was not activated.`, report);
  checkInterrupted(signal);   // the last moment an interrupt keeps the previous export

  save({ ...loadConfig(opts.configFile), activeExportId: exportId });   // reread, so settings changed meanwhile survive
  log(`Active export: ${exportId}`);
  log(report.summary);
  checkInterrupted(signal);   // the export is active; an interrupt here only stops the textures

  await extractTextures(serverFolder, cfg, hooks, log, warn);
  return { exportId, report };
}

/**
 * One export, start to finish: the server folder, the lock, the jar, the port, the clone, the run, the checks, the
 * activation and the textures; the clone is removed on the way out (`--keep-clone` aside). Resolves with the export that
 * is now active; every other outcome throws an `ExportPipelineError` whose `code` is the exit code the CLI would use,
 * and the previous export stays active.
 */
export async function runExportPipeline(opts: ExportPipelineOptions, hooks: ExportPipelineHooks): Promise<ExportPipelineResult> {
  const log = hooks.onLog;
  const warn = hooks.onError ?? hooks.onLog;
  const save = hooks.saveConfig ?? ((cfg: AppConfig) => { saveConfig(cfg, opts.configFile); });
  // the JVM starts in the clone, so a relative java path is made absolute
  const java = opts.java.includes('/') ? resolve(opts.java) : opts.java;
  const run = { ...opts, java };

  const { folder: serverFolder, cfg } = serverFolderOf(run, opts.config, log, save);
  let release: () => void;
  try {
    release = acquireLock(resolve(opts.lockFile ?? LOCK_FILE));
  } catch (err) {
    if (err instanceof LockHeldError) {
      throw new ExportPipelineError(`Cannot start: ${err.message}. Wait for it to finish.`, EXPORT_CODE.FAILED);
    }
    throw err;
  }
  log(`Holding the export lock ${LOCK_FILE}`);

  const made: { clone: string | null } = { clone: null };   // set once cloneServer made it; only that folder is removed
  try {
    return await exportAndActivate(run, cfg, serverFolder, { ...hooks, onClone: (dir) => { made.clone = dir; } }, log, warn, save);
  } finally {
    const { clone } = made;
    if (clone !== null && run.keepClone) log(`Kept the clone in ${CLONE_DIR} (--keep-clone)`);
    else if (clone !== null) {
      try {
        await rm(clone, { recursive: true, force: true });
        log(`Removed the clone ${CLONE_DIR}`);
      } catch (err) {
        warn(`Could not remove the clone ${clone}: ${messageOf(err)}`);
      }
    }
    release();
  }
}
