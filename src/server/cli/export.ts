// `npm run export -- [--server <folder>] [--pack-version <v>] [--jar <path>] [--java <path>] [--timeout-min <n>]
// [--keep-clone] [--skip-sections <a,b>]`: exports the pack from an APFS clone of the server folder (never the folder
// itself) into a new `data/export/<exportId>/` and makes it the active export once it passes validation, which compares
// it with the export that is active now. The steps themselves are the library in `../export/pipeline.ts`, which the
// running planner uses for its export jobs (U1a); this file is its command line: parse the flags, send the pipeline's
// lines to stdout and stderr, and pick the exit code.
// Exit 0 activated; 1 the export or its validation failed (the previous export stays active); 2 bad arguments or
// settings; 130 interrupted. Every path is resolved from the working directory, which is the repo root under npm.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type AppConfig } from '../config.ts';
import { EXPORT_CODE, ExportPipelineError, runExportPipeline, type ExportPipelineHooks } from '../export/pipeline.ts';
import { EXPORT_TIMEOUT_MS } from '../export/run.ts';

const USAGE = 'Usage: npm run export -- [--server <folder>] [--pack-version <v>] [--jar <path>] [--java <path>] '
  + '[--timeout-min <n>] [--keep-clone] [--skip-sections <a,b>]';

/** A bad command line, printed with the usage. */
class CliError extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

interface Options {
  help: boolean; server?: string; packVersion?: string; jar?: string; java: string; timeoutMin: number; keepClone: boolean;
  skipSections: string[];
}

function parseOptions(argv: string[]): Options {
  let values: {
    help?: boolean; server?: string; 'pack-version'?: string; jar?: string; java?: string; 'timeout-min'?: string;
    'keep-clone'?: boolean; 'skip-sections'?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv, strict: true, allowPositionals: false,
      options: {
        help: { type: 'boolean', short: 'h' }, server: { type: 'string' }, 'pack-version': { type: 'string' },
        jar: { type: 'string' }, java: { type: 'string' }, 'timeout-min': { type: 'string' },
        'keep-clone': { type: 'boolean' }, 'skip-sections': { type: 'string' },
      },
    }));
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), EXPORT_CODE.USAGE);
  }
  for (const flag of ['server', 'pack-version', 'jar', 'java', 'skip-sections'] as const) {
    if (values[flag] !== undefined && values[flag].trim() === '') throw new CliError(`--${flag} needs a value`, EXPORT_CODE.USAGE);
  }
  const timeout = values['timeout-min'];
  if (timeout !== undefined && !(/^\d+(\.\d+)?$/.test(timeout) && Number(timeout) > 0)) {
    throw new CliError(`--timeout-min must be a number of minutes above 0, got "${timeout}"`, EXPORT_CODE.USAGE);
  }
  const skipSections = (values['skip-sections'] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  const java = values.java ?? 'java';
  return {
    help: values.help === true, server: values.server, packVersion: values['pack-version'], jar: values.jar,
    java: java.includes('/') ? resolve(java) : java,   // the JVM starts in the clone, so a relative path is made absolute
    timeoutMin: timeout === undefined ? EXPORT_TIMEOUT_MS / 60_000 : Number(timeout),
    keepClone: values['keep-clone'] === true, skipSections,
  };
}

const say = (line: string) => process.stdout.write(`${line}\n`);
const tell = (text: string) => process.stderr.write(`${text}\n`);

/**
 * The pipeline for one command line: its lines go to the terminal, and the exit code says what happened. Once the steps
 * have begun (the first state), a failure also says which export is active.
 */
async function exportPack(opts: Options, signal: AbortSignal): Promise<number> {
  const exitCode = (err: unknown) => {
    if (signal.aborted) return EXPORT_CODE.INTERRUPTED;
    if (err instanceof ExportPipelineError || err instanceof CliError) return err.code;
    return err instanceof ConfigError ? EXPORT_CODE.USAGE : EXPORT_CODE.FAILED;
  };
  const fail = (err: unknown) => {
    tell(err instanceof Error ? err.message : String(err));
    return exitCode(err);
  };

  let cfg: AppConfig;
  try {
    cfg = loadConfig();
  } catch (err) {
    return fail(err);
  }
  let started = false;   // the first state arrives with the lock held, so a usage error does not name an export
  const hooks: ExportPipelineHooks = { onState: () => { started = true; }, onLog: say, onError: tell, signal };
  try {
    await runExportPipeline(
      {
        config: cfg, server: opts.server ?? null, packVersion: opts.packVersion, jar: opts.jar, java: opts.java,
        timeoutMin: opts.timeoutMin, keepClone: opts.keepClone, skipSections: opts.skipSections,
      },
      hooks,
    );
    return 0;
  } catch (err) {
    const code = fail(err);
    if (started) {
      tell(cfg.activeExportId === null ? 'No export is active yet.' : `The active export is still ${cfg.activeExportId}.`);
    }
    return code;
  }
}

export async function main(argv: string[]): Promise<number> {
  let opts: Options;
  try {
    opts = parseOptions(argv);
  } catch (err) {
    if (err instanceof CliError) {
      tell(`${err.message}\n${USAGE}`);
      return err.code;
    }
    throw err;
  }
  if (opts.help) {
    say(USAGE);
    return 0;
  }
  // Ctrl-C, SIGTERM or a closed terminal (SIGHUP) stops the export copy (its whole process group) instead of leaving it
  // running: the JVM has its own process group, so the terminal's hangup never reaches it, and without a handler Node
  // would exit at once and leave it running with no watchdog.
  const interrupt = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    if (!interrupt.signal.aborted) tell(`${signal}: stopping the export…`);
    interrupt.abort();
  };
  // A closed output pipe (`npm run export | head`) must not end the process before the copy is stopped and cleaned up.
  const ignore = () => {};
  process.stdout.on('error', ignore);
  process.stderr.on('error', ignore);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  try {
    return await exportPack(opts, interrupt.signal);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
