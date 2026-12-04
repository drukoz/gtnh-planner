// The export jobs of the running planner (U1a): `npm run export` as a background job with progress, so the planner can
// make an export itself, watch its states and lines, cancel it, and switch to what it made without a restart.
//
// One job runs at a time, in start order, and the pipeline's own lock file keeps a command line on another terminal
// from starting a second export at the same time. A job lives in memory: its state (`EXPORT_JOB_STATE`), the last 200
// lines it logged, the export it made and the issues its checks reported, exactly as `ExportJobStatus` shares them. Its
// lines also go to `<exportDir>/export-run.log`, the file the export server copy writes its own output to.
//
// A job that exports successfully activates its export in the running server: the in-memory config and
// `data/config.json` both change, so `app.pack()` reloads the pack and the asset service drops the export folder it had
// cached. `activate` does the same for an older export the user picks.

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configPath, exportDirFor, loadConfig, saveConfig, type AppConfig } from '../config.ts';
import { MARKER_OK } from '../pack/format.ts';
import {
  EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type ExportJobState, type ExportJobStatus, type PackUploadKind,
} from '../../shared/types/api.ts';
import {
  ExportCheckError, LOCK_FILE, RUN_LOG, runExportPipeline,
  type ExportPipelineHooks, type ExportPipelineOptions, type ExportPipelineResult,
} from './pipeline.ts';
import { EXPORT_TIMEOUT_MS } from './run.ts';

/** The lines a job's status keeps, newest last (the contract of `ExportJobStatus.log`). */
const LOG_LINES = 200;
/** The words the UI and the job's own lines name a state with, indexed by `EXPORT_JOB_STATE`. */
const STATE_WORDS: readonly string[] = [
  'queued', 'uploading', 'cloning', 'exporting', 'checking', 'extracting textures', 'done', 'failed', 'cancelled',
];

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const stateWord = (state: ExportJobState): string => STATE_WORDS[state] ?? String(state);

/** A job is finished at `done`, `failed` or `cancelled`; until then it holds the export to itself. */
function isRunning(state: ExportJobState): boolean {
  return state < EXPORT_JOB_STATE.DONE;
}

/** The caller cannot go on with this job manager: a bad request, a second job, an export that is not there. */
export class ExportJobsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExportJobsError';
  }
}

/** The pipeline; a test injects a fake one so no JVM, clone or export folder is needed. */
export type ExportPipelineRunner = (opts: ExportPipelineOptions, hooks: ExportPipelineHooks) => Promise<ExportPipelineResult>;

/** Beyond the server folder, a job takes the export CLI's flags. */
export interface StartExportJob {
  java?: string;
  jar?: string;
  packVersion?: string;
  timeoutMin?: number;
  keepClone?: boolean;
  skipSections?: readonly string[];
}

/** What a job manager needs; everything but the config has a working default. */
export interface ExportJobsOptions {
  /** The app's in-memory config: activation writes its `activeExportId` as well as the file, so the pack reloads (U1a). */
  config: AppConfig;
  /** `data/config.json` (default `configPath()`). */
  configFile?: string;
  /** Drops the asset service's cached export folder, so the new export's textures are read at once (U1a). */
  resetAssets?: () => void;
  /** The export steps (default `runExportPipeline`); tests inject a fake. */
  run?: ExportPipelineRunner;
  /** Job ids (default a random uuid); tests need predictable ones. */
  newJobId?: () => string;
  /** The clock of `startedAt`. */
  now?: () => Date;
  /** The lock file (default `.local/export.lock` of the working directory), the same one the CLI takes. */
  lockFile?: string;
}

/** One job of this server run; `statusOf` shares it as the API's `ExportJobStatus`. */
interface Job {
  id: string;
  kind: PackUploadKind;
  state: ExportJobState;
  startedAt: string;
  log: string[];
  exportId: string | null;
  issues: ExportJobStatus['issues'];
  controller: AbortController;
  /** The user asked for this job to stop; the signal is what the pipeline stops on. */
  cancelled: boolean;
  /** `<exportDir>/export-run.log`, once the pipeline names its export folder; every line is appended to it. */
  logFile: string | null;
  /** The log-file appends, one after another; never rejects. */
  writes: Promise<void>;
}

/**
 * The export jobs of one app (U1a): `start` queues a server folder export and answers its id, `status` and `list`
 * report how far it got, `cancel` stops it, and a run that exports activates its export in the running server.
 * A test injects a fake `run` so no clone, JVM or export folder is involved.
 */
export class ExportJobs {
  private readonly config: AppConfig;
  private readonly configFile: string;
  private readonly resetAssets: () => void;
  private readonly run: ExportPipelineRunner;
  private readonly newJobId: () => string;
  private readonly now: () => Date;
  private readonly lockFile: string;
  /** The jobs of this server run, oldest first; they live in memory. */
  private readonly jobs = new Map<string, Job>();
  /** Jobs start one after another, in the order they were started; this chain never rejects. */
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: ExportJobsOptions) {
    this.config = opts.config;
    this.configFile = opts.configFile ?? configPath();
    this.resetAssets = opts.resetAssets ?? (() => {});
    this.run = opts.run ?? runExportPipeline;
    this.newJobId = opts.newJobId ?? (() => randomUUID());
    this.now = opts.now ?? (() => new Date());
    this.lockFile = opts.lockFile ?? resolve(LOCK_FILE);
  }

  /**
   * Queues a server folder export and answers its id at once. The job runs when the export is free: one runs at a time,
   * so starting one while another of this server is queued or running throws and names it, as does a kind this manager
   * cannot run yet (an NEI dump comes with U1b) and a server folder that is not a folder.
   */
  start(serverFolder: string, kind: PackUploadKind, job: StartExportJob = {}): string {
    if (kind !== PACK_UPLOAD_KIND.SERVER) {
      throw new ExportJobsError(
        `An export job of kind ${kind} is not served yet: only a server folder export (kind ${PACK_UPLOAD_KIND.SERVER}) runs here.`,
      );
    }
    const folder = resolve(serverFolder);
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new ExportJobsError(`The server folder ${folder} does not exist or is not a folder.`);
    }
    const running = this.running();
    if (running !== null) {
      throw new ExportJobsError(`An export job is already running: ${running.id} (${stateWord(running.state)}). Wait for it or cancel it.`);
    }
    const entry: Job = {
      id: this.newJobId(), kind, state: EXPORT_JOB_STATE.QUEUED, startedAt: this.now().toISOString(),
      log: [], exportId: null, issues: [], controller: new AbortController(), cancelled: false, logFile: null,
      writes: Promise.resolve(),
    };
    this.jobs.set(entry.id, entry);
    this.queue = this.queue.then(() => this.runJob(entry, folder, job));
    return entry.id;
  }

  /** The status of a job of this server run; null for an id it does not know. */
  status(jobId: string): ExportJobStatus | null {
    const entry = this.jobs.get(jobId);
    return entry === undefined ? null : this.statusOf(entry);
  }

  /** Every job of this server run, newest first. */
  list(): ExportJobStatus[] {
    return [...this.jobs.values()].reverse().map((entry) => this.statusOf(entry));
  }

  /**
   * Stops a queued or running job: the signal stops the export server copy and the clone cleanup (`run.ts`), a job that
   * has not started is dropped from the queue, and the job ends cancelled. True when it stopped something, false for an
   * unknown or finished job.
   */
  cancel(jobId: string): boolean {
    const entry = this.jobs.get(jobId);
    if (entry === undefined || !isRunning(entry.state)) return false;
    entry.cancelled = true;
    entry.controller.abort();
    // A job that has not started leaves the queue's way immediately; one that runs stops with its signal.
    if (entry.state === EXPORT_JOB_STATE.QUEUED) entry.state = EXPORT_JOB_STATE.CANCELLED;
    return true;
  }

  /**
   * Makes an older export the active one, as a finished job would: `data/config.json` and the in-memory config both
   * change and the asset service drops the export folder it cached, so the planner answers from `exportId` without a
   * restart. The export's folder must exist and hold `EXPORT_OK`; `ConfigError` for an id that is not a folder name.
   */
  activate(exportId: string): void {
    const dir = exportDirFor(this.config, exportId);
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new ExportJobsError(`There is no export ${exportId} in ${dir}.`);
    }
    if (!existsSync(join(dir, MARKER_OK))) {
      throw new ExportJobsError(`${dir} has no ${MARKER_OK}: that export never finished, so it cannot be activated.`);
    }
    this.applyActivation(exportId);
  }

  /** Resolves once no job is queued or running and every log line of this server's jobs has been written. */
  async idle(): Promise<void> {
    let chain: Promise<void>;
    do {
      chain = this.queue;
      await chain;
    } while (this.queue !== chain);
    await Promise.all([...this.jobs.values()].map((entry) => entry.writes));
  }

  /** The queued or running job that holds the export, else null. */
  private running(): Job | null {
    for (const entry of this.jobs.values()) if (isRunning(entry.state)) return entry;
    return null;
  }

  /** The status as the API shares it: the log and the issues are copies, so a caller cannot change a running job. */
  private statusOf(entry: Job): ExportJobStatus {
    return {
      jobId: entry.id, kind: entry.kind, state: entry.state, startedAt: entry.startedAt,
      log: [...entry.log], exportId: entry.exportId, issues: [...entry.issues],
    };
  }

  /** The job's log: the last `LOG_LINES` lines for its status, and `RUN_LOG` in its export folder once that exists. */
  private line(entry: Job, text: string): void {
    entry.log.push(text);
    if (entry.log.length > LOG_LINES) entry.log.splice(0, entry.log.length - LOG_LINES);
    const file = entry.logFile;
    if (file === null) return;
    entry.writes = entry.writes.then(() => appendFile(file, `${text}\n`, 'utf8').catch(() => {}));
  }

  /** Writes the settings to their file and into the in-memory config the running server reads, then drops the assets. */
  private writeConfig(cfg: AppConfig): void {
    saveConfig(cfg, this.configFile);
    Object.assign(this.config, cfg);   // `app.pack()` reloads when its `activeExportId` changes (app.ts)
    this.resetAssets();                // and the asset service forgets the export folder it cached (U1a)
  }

  /** The export is active: in the file first, then in the config the pack and the assets read. */
  private applyActivation(exportId: string): void {
    this.writeConfig({ ...loadConfig(this.configFile), activeExportId: exportId });   // reread, as the CLI does
  }

  /** One job, start to finish; every failure is logged and lands in the job's state, so this never rejects. */
  private async runJob(entry: Job, serverFolder: string, job: StartExportJob): Promise<void> {
    if (entry.cancelled) {
      this.line(entry, `Job ${entry.id} cancelled before it started.`);
      entry.state = EXPORT_JOB_STATE.CANCELLED;
      return;
    }
    const hooks: ExportPipelineHooks = {
      signal: entry.controller.signal,
      onState: (state) => { entry.state = state; },
      onLog: (line) => this.line(entry, line),
      onError: (line) => this.line(entry, line),
      onBuildLine: (line) => this.line(entry, line),
      onExportDir: (dir) => { entry.logFile = join(dir, RUN_LOG); },
      saveConfig: (cfg) => { this.writeConfig(cfg); },   // the pipeline's activation of the new export (U1a)
    };
    const opts: ExportPipelineOptions = {
      config: this.config,
      server: serverFolder,
      packVersion: job.packVersion,
      jar: job.jar,
      java: job.java ?? 'java',
      timeoutMin: job.timeoutMin ?? EXPORT_TIMEOUT_MS / 60_000,
      keepClone: job.keepClone ?? false,
      skipSections: job.skipSections ?? [],
      configFile: this.configFile,
      lockFile: this.lockFile,
    };
    this.line(entry, `Export job ${entry.id} for ${serverFolder}`);
    try {
      const { exportId, report } = await this.run(opts, hooks);
      entry.exportId = exportId;
      entry.issues = report.issues.map((issue) => ({ level: issue.level, code: issue.code, text: issue.text }));
      entry.state = EXPORT_JOB_STATE.DONE;
      this.line(entry, `Job ${entry.id} done: export ${exportId} is active.`);
    } catch (err) {
      for (const line of messageOf(err).split('\n')) this.line(entry, line);
      if (err instanceof ExportCheckError) entry.issues = err.report.issues.map((i) => ({ level: i.level, code: i.code, text: i.text }));
      const cancelled = entry.cancelled || entry.controller.signal.aborted;
      entry.state = cancelled ? EXPORT_JOB_STATE.CANCELLED : EXPORT_JOB_STATE.FAILED;
      const keeps = cancelled ? '' : `: the active export is still ${this.config.activeExportId ?? 'none'}.`;
      this.line(entry, `Job ${entry.id} ${stateWord(entry.state)}${keeps}`);
    }
  }
}
