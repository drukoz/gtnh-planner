// The export jobs with a fake pipeline (the runner is injected), so no clone, JVM or export folder is involved: one job at
// a time, the state order, cancel, what activation changes, and that a failed check leaves the active export alone.
// Everything is written under a temporary folder — the repo's data/ is never touched.

import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig, saveConfig, type AppConfig } from '../../../src/server/config.ts';
import { ExportJobs, ExportJobsError, type ExportPipelineRunner } from '../../../src/server/export/jobs.ts';
import {
  ExportCheckError, RUN_LOG, type ExportPipelineOptions, type ExportPipelineResult,
} from '../../../src/server/export/pipeline.ts';
import type { ValidationReport } from '../../../src/server/export/validate.ts';
import { EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type ExportJobState } from '../../../src/shared/types/api.ts';

const STARTED_AT = '2026-11-04T12:00:00.000Z';
/** Lets the queued job reach its first await, so its state, signal and lines are the running job's. */
const settled = () => new Promise((done) => { setTimeout(done, 0); });

const report = (ok: boolean, issues: ValidationReport['issues'] = []): ValidationReport => ({
  ok, issues, pack: null, summary: 'items 12 · fluids 3 · recipes 40 · maps 141',
});

/** The temporary folders a fake run needs. */
interface Box { dir: string; configDir: string }

interface Fake extends Box {
  jobs: ExportJobs;
  config: AppConfig;
  configFile: string;
  serverFolder: string;
  /** What each run was called with, in start order. */
  calls: ExportPipelineOptions[];
  /** Every state the jobs reported, in order. */
  states: ExportJobState[];
  /** How often the asset service was told to drop the export folder it cached. */
  resets: number;
}

/**
 * A job manager with a fake pipeline: `make` builds the runner once the temporary folders are known, so the test drives
 * the states, the lines, the activation and the outcome. Settings and lock file are those folders' — never `data/`.
 */
async function setup(make: (box: Box) => ExportPipelineRunner): Promise<Fake> {
  const dir = await mkdtemp(join(tmpdir(), 'gp-jobs-'));
  const serverFolder = join(dir, 'GT_New_Horizons_2.9.0-RC-1_Server_Java_17-26');
  await mkdir(join(serverFolder, 'mods'), { recursive: true });
  const box: Box = { dir, configDir: join(dir, 'data') };
  const configFile = join(box.configDir, 'config.json');
  const config: AppConfig = { ...DEFAULT_CONFIG, dataDir: box.configDir, serverFolder, activeExportId: 'old' };
  saveConfig(config, configFile);   // the settings a job's run rereads when it activates
  let started = 0;
  const fake: Fake = {
    ...box, config, configFile, serverFolder, calls: [], states: [], resets: 0,
    jobs: new ExportJobs({
      config, configFile, lockFile: join(dir, 'export.lock'),
      resetAssets: () => { fake.resets++; },
      newJobId: () => `job${++started}`,
      now: () => new Date(STARTED_AT),
      run: (opts, hooks) => {
        fake.calls.push(opts);
        const onState = hooks.onState;
        return make(box)(opts, { ...hooks, onState: (state) => { fake.states.push(state); onState(state); } });
      },
    }),
  };
  return fake;
}

/** Makes and returns `<dataDir>/export/<exportId>`, as a run that exported into it would have it. */
async function exportDirOf(box: Box, exportId: string): Promise<string> {
  const dir = join(box.configDir, 'export', exportId);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** A run that walks the states, activates `exportId` through the hooks, and ends with one warning. */
function okRun(box: Box, exportId: string): ExportPipelineRunner {
  return async (opts, hooks) => {
    const exportDir = await exportDirOf(box, exportId);
    hooks.onState(EXPORT_JOB_STATE.CLONING);
    hooks.onLog(`Export ${exportId} goes to ${exportDir}`);
    hooks.onExportDir?.(exportDir);
    hooks.onState(EXPORT_JOB_STATE.EXPORTING);
    hooks.onLog('Running the export server copy');
    hooks.onState(EXPORT_JOB_STATE.CHECKING);
    hooks.onLog('Checks: 0 errors, 1 warning');
    hooks.saveConfig?.({ ...opts.config, activeExportId: exportId });
    hooks.onState(EXPORT_JOB_STATE.TEXTURES);
    hooks.onLog('Extracting the textures');
    return { exportId, report: report(true, [{ level: 'warn', code: 'vein-count', text: 'found 120 veins' }]) };
  };
}

/** A run that stops at the gate the test opens, the way a server copy that exports for a minute does. */
function gatedRun(): { run: ExportPipelineRunner; release: () => void } {
  let release = () => {};
  const gate = new Promise<void>((done) => { release = done; });
  return {
    release,
    run: (_opts, hooks) => {
      hooks.onState(EXPORT_JOB_STATE.CLONING);
      return gate.then(() => ({ exportId: 'e1', report: report(true) }));
    },
  };
}

describe('ExportJobs', () => {
  it('runs one job at a time and names the running job', async () => {
    const gate = gatedRun();
    const fake = await setup(() => gate.run);

    const first = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    expect(fake.jobs.status(first)).toEqual({
      jobId: first, kind: PACK_UPLOAD_KIND.SERVER, state: EXPORT_JOB_STATE.QUEUED, startedAt: STARTED_AT,
      log: [], exportId: null, issues: [],
    });
    await settled();
    expect(fake.jobs.status(first)?.state).toBe(EXPORT_JOB_STATE.CLONING);

    expect(() => fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER)).toThrow(ExportJobsError);
    expect(() => fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER)).toThrow(`already running: ${first}`);
    expect(fake.jobs.list()).toHaveLength(1);   // a refused start queues nothing

    gate.release();
    await fake.jobs.idle();
    expect(fake.jobs.status(first)?.state).toBe(EXPORT_JOB_STATE.DONE);

    const second = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);   // the export is free again
    await fake.jobs.idle();
    expect(fake.jobs.status(second)?.state).toBe(EXPORT_JOB_STATE.DONE);
    expect(fake.jobs.list()[0]!.jobId).toBe(second);   // newest first
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toMatchObject({
      server: fake.serverFolder, java: 'java', timeoutMin: 15, keepClone: false, skipSections: [],
      configFile: fake.configFile, lockFile: join(fake.dir, 'export.lock'),
    });
  });

  it('reports the states in order, with its lines and its issues', async () => {
    const fake = await setup((box) => okRun(box, 'e1'));
    const id = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    await fake.jobs.idle();

    expect(fake.states).toEqual([
      EXPORT_JOB_STATE.CLONING, EXPORT_JOB_STATE.EXPORTING, EXPORT_JOB_STATE.CHECKING, EXPORT_JOB_STATE.TEXTURES,
    ]);
    const status = fake.jobs.status(id)!;
    expect(status).toMatchObject({ jobId: id, state: EXPORT_JOB_STATE.DONE, exportId: 'e1' });
    expect(status.issues).toEqual([{ level: 'warn', code: 'vein-count', text: 'found 120 veins' }]);
    expect(status.log).toEqual([
      `Export job ${id} for ${fake.serverFolder}`,
      `Export e1 goes to ${join(fake.configDir, 'export', 'e1')}`,
      'Running the export server copy',
      'Checks: 0 errors, 1 warning',
      'Extracting the textures',
      `Job ${id} done: export e1 is active.`,
    ]);
  });

  it('activates the new export in the running server and drops the assets of the old one', async () => {
    const fake = await setup((box) => okRun(box, 'e1'));
    fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    await fake.jobs.idle();

    expect(fake.config.activeExportId).toBe('e1');   // the in-memory config: app.pack() reloads on this
    expect(loadConfig(fake.configFile).activeExportId).toBe('e1');
    expect(fake.resets).toBe(1);
  });

  it('appends its lines to export-run.log, where the export copy wrote its own', async () => {
    const fake = await setup((box) => async (_opts, hooks) => {
      const dir = await exportDirOf(box, 'e1');
      await writeFile(join(dir, RUN_LOG), 'Minecraft server startup\n');
      hooks.onExportDir?.(dir);
      hooks.onLog('Checks: 0 errors, 0 warnings');
      hooks.onError?.('warning: kept the clone');
      hooks.saveConfig?.({ ..._opts.config, activeExportId: 'e1' });
      return { exportId: 'e1', report: report(true) };
    });
    const id = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    await fake.jobs.idle();

    const log = await readFile(join(fake.configDir, 'export', 'e1', RUN_LOG), 'utf8');
    expect(log.split('\n')).toEqual([
      'Minecraft server startup',
      'Checks: 0 errors, 0 warnings',
      'warning: kept the clone',
      `Job ${id} done: export e1 is active.`,
      '',
    ]);
  });

  it('cancels a running job through its signal', async () => {
    const seen: { signal: AbortSignal | null } = { signal: null };
    const fake = await setup(() => (_opts, hooks) => {
      seen.signal = hooks.signal ?? null;
      hooks.onState(EXPORT_JOB_STATE.EXPORTING);
      return new Promise<ExportPipelineResult>((_done, fail) => {
        hooks.signal?.addEventListener('abort', () => fail(new Error('Interrupted: the export server copy was stopped.')), { once: true });
      });
    });
    const id = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    await settled();
    expect(fake.jobs.status(id)?.state).toBe(EXPORT_JOB_STATE.EXPORTING);

    expect(fake.jobs.cancel(id)).toBe(true);
    await fake.jobs.idle();
    expect(seen.signal?.aborted).toBe(true);
    const status = fake.jobs.status(id)!;
    expect(status.state).toBe(EXPORT_JOB_STATE.CANCELLED);
    expect(status.log).toContain('Interrupted: the export server copy was stopped.');
    expect(status.log.at(-1)).toBe(`Job ${id} cancelled`);
    expect(fake.jobs.cancel(id)).toBe(false);      // finished
    expect(fake.jobs.cancel('nope')).toBe(false);   // unknown
    expect(fake.config.activeExportId).toBe('old');   // a cancelled export changes nothing
  });

  it('cancels a job that is queued behind another', async () => {
    const gate = gatedRun();
    const fake = await setup((box) => {
      const run = okRun(box, 'e2');
      return (opts, hooks) => (fake.calls.length === 1 ? gate.run(opts, hooks) : run(opts, hooks));
    });
    const first = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    gate.release();
    await fake.jobs.idle();

    const second = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    expect(fake.jobs.cancel(second)).toBe(true);
    const third = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    gate.release();
    await fake.jobs.idle();

    expect(fake.jobs.status(first)?.state).toBe(EXPORT_JOB_STATE.DONE);
    expect(fake.jobs.status(second)?.state).toBe(EXPORT_JOB_STATE.CANCELLED);
    expect(fake.jobs.status(second)?.log.at(-1)).toBe(`Job ${second} cancelled before it started.`);
    expect(fake.jobs.status(third)?.state).toBe(EXPORT_JOB_STATE.DONE);
    expect(fake.calls).toHaveLength(2);   // the cancelled job never reached the pipeline
  });

  it('leaves the active export alone when the checks fail, and keeps their issues', async () => {
    const issues = [{ level: 'error' as const, code: 'few-maps', text: 'the export has 3 recipe maps' }];
    const fake = await setup((box) => async (_opts, hooks) => {
      hooks.onState(EXPORT_JOB_STATE.CHECKING);
      hooks.onLog('error few-maps: the export has 3 recipe maps');
      const dir = await exportDirOf(box, 'e1');
      throw new ExportCheckError(`The export in ${dir} failed its checks and was not activated.`, report(false, issues));
    });
    const id = fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.SERVER);
    await fake.jobs.idle();

    const status = fake.jobs.status(id)!;
    expect(status.state).toBe(EXPORT_JOB_STATE.FAILED);
    expect(status.exportId).toBeNull();
    expect(status.issues).toEqual(issues);
    expect(status.log.at(-1)).toBe(`Job ${id} failed: the active export is still old.`);
    expect(fake.config.activeExportId).toBe('old');
    expect(loadConfig(fake.configFile).activeExportId).toBe('old');
    expect(fake.resets).toBe(0);
  });

  it('activates an older export that is there and finished', async () => {
    const fake = await setup((box) => okRun(box, 'e1'));
    const dir = join(fake.configDir, 'export', 'e0');

    expect(() => fake.jobs.activate('e0')).toThrow(/There is no export e0/);   // the folder is not there
    await mkdir(dir, { recursive: true });
    expect(() => fake.jobs.activate('e0')).toThrow(/has no EXPORT_OK/);        // there, but never finished
    await writeFile(join(dir, 'EXPORT_OK'), '');
    fake.jobs.activate('e0');
    expect(fake.config.activeExportId).toBe('e0');
    expect(loadConfig(fake.configFile).activeExportId).toBe('e0');
    expect(fake.resets).toBe(1);
    expect(fake.jobs.list()).toEqual([]);   // switching by hand is not a job
  });

  it('refuses a folder that is not one and a kind it cannot run yet', async () => {
    const fake = await setup((box) => okRun(box, 'e1'));
    expect(() => fake.jobs.start(join(fake.dir, 'not-here'), PACK_UPLOAD_KIND.SERVER)).toThrow(/does not exist or is not a folder/);
    expect(() => fake.jobs.start(fake.serverFolder, PACK_UPLOAD_KIND.NEI_MERGE)).toThrow(/kind 1/);
    expect(fake.jobs.list()).toEqual([]);
  });
});
