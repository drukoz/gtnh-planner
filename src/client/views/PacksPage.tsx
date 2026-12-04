// The Packs page (architecture §11.56): the packs this server holds and which one the planner runs on, and the three ways
// to add one — a GTNH 2.7+ server folder, an NEI dump added to the pack in use, or an NEI dump standing on its own. A
// picked folder is read in this browser and sent file by file; the export job that follows is asked every 2 s what it has
// reached, and says so with its own log lines and what it found. Uploading is allowed only from the computer the planner
// runs on, or once a password is set: the server says which, and its words are shown as it wrote them.

import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type ExportJobStatus, type PackSummary, type PackUploadKind } from '../../shared/types/api.ts';
import { messageOf } from '../api/client.ts';
import { InlineConfirm } from '../components/InlineConfirm.tsx';
import { formatNumber, localTime } from '../format.ts';
import {
  followJob, JOB_STATE_TEXT, jobHasEnded, KIND_TEXT, packPickOf, packsApi, uploadPack,
  type PackPick, type PackUploadProgress, type PickedFile,
} from '../state/packs.ts';
import { showToast } from '../state/toasts.ts';
import { formatSize, plural } from '../world/smart.ts';

/** The README section N1 documents, and the mod-profile doc: the two pages that explain what a pack is made of. */
const NEI_DUMP_DOC = 'https://github.com/drukoz/gtnh-planner/blob/main/README.md#making-an-nei-dump';
const MOD_PROFILES_DOC = 'https://github.com/drukoz/gtnh-planner/blob/main/docs/mod-profiles.md';
/** The log lines shown: the job keeps the last 200, the box shows the newest of them and scrolls to the rest. */
const LOG_LINES = 60;

function Section(props: { title: string; children: ReactNode }): ReactElement {
  const id = useId();
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>{props.title}</h2>
      {props.children}
    </section>
  );
}

const isAbort = (err: unknown): boolean => (err as { name?: unknown } | null)?.name === 'AbortError';

// ---- the packs ----

/** The pack whose "Use this pack" is open, whether the server is answering it, and what it answered. */
export interface Activation { exportId: string; busy: boolean; error: string | null }

/** One pack: its versions, when it was exported, what it holds, and the way to make it the pack the planner runs on. */
export function PackCard(props: {
  pack: PackSummary; activating: Activation | null;
  onAsk(exportId: string): void; onActivate(exportId: string): void; onDismiss(): void;
}): ReactElement {
  const { pack, activating, onAsk, onActivate, onDismiss } = props;
  const asked = activating?.exportId === pack.exportId;
  const busy = activating?.busy === true;
  return (
    <li className="card" data-testid="pack-card" data-active={pack.active}>
      <div className="row">
        <strong>{pack.packVersion}</strong>
        {pack.active && <span className="badge" data-testid="pack-active">In use</span>}
        {pack.nei !== null && (
          <span className="badge" data-testid="pack-nei">
            {`NEI: ${formatNumber(pack.nei.handlers)} handlers, ${formatNumber(pack.nei.recipes)} recipes`}
          </span>
        )}
      </div>
      <p className="muted">
        {`GregTech ${pack.gtVersion} · exported ${localTime(pack.exportedAt)} · ${formatNumber(pack.mods)} mods · ${formatNumber(pack.recipes)} recipes`}
      </p>
      {pack.standalone && <p className="muted small" data-testid="pack-nei-only">NEI only (no world data or 3D structures)</p>}
      {!pack.active && (asked ? (
        <InlineConfirm
          question={`Use the pack ${pack.packVersion}? Every project plans against it afterwards, so its recipes change.`}
          confirmLabel="Use this pack"
          cancelLabel="Keep the current pack"
          busy={busy}
          error={activating?.error ?? null}
          onConfirm={() => onActivate(pack.exportId)}
          onCancel={onDismiss}
        />
      ) : (
        <div>
          <button type="button" className="small" disabled={busy} data-testid="pack-activate" onClick={() => onAsk(pack.exportId)}>
            Use this pack
          </button>
        </div>
      ))}
    </li>
  );
}

/** Every pack the server holds, newest first, the one in use marked. */
export function PackList(props: {
  packs: PackSummary[] | null; error: string | null; activating: Activation | null;
  onAsk(exportId: string): void; onActivate(exportId: string): void; onDismiss(): void;
}): ReactElement {
  const { packs, error, activating, onAsk, onActivate, onDismiss } = props;
  return (
    <>
      {error !== null && <p className="error" role="alert">{`Could not list the packs: ${error}`}</p>}
      {packs === null ? (
        error === null && <p className="muted">Loading the packs…</p>
      ) : packs.length === 0 ? (
        <p className="muted">No pack on this server yet. Upload a GTNH server folder below to make the first one.</p>
      ) : (
        <ul className="cards">
          {packs.map((p) => (
            <PackCard key={p.exportId} pack={p} activating={activating} onAsk={onAsk} onActivate={onActivate} onDismiss={onDismiss} />
          ))}
        </ul>
      )}
    </>
  );
}

// ---- the upload choices ----

/** What picking a folder gave: the kind it is for, the folder's name, and what the upload will send. */
export interface PickedUpload { kind: PackUploadKind; label: string; pick: PackPick }

/** What a pick of `kind` says about itself: a server folder names what it leaves out. */
function pickText(picked: PickedUpload): string {
  const { files, bytes, skipped } = picked.pick;
  const sent = `${picked.label}: ${plural(files.length, 'file')}, ${formatSize(bytes)}`;
  return picked.kind === PACK_UPLOAD_KIND.SERVER && skipped > 0
    ? `${sent}. Left out ${plural(skipped, 'file')} of the worlds, backups, logs and crash reports.`
    : sent;
}

const UPLOAD_BUTTON: Record<PackUploadKind, string> = {
  [PACK_UPLOAD_KIND.SERVER]: 'Send the server folder',
  [PACK_UPLOAD_KIND.NEI_MERGE]: 'Send the dump',
  [PACK_UPLOAD_KIND.NEI_STANDALONE]: 'Send the dump',
};

function Choice(props: {
  kind: PackUploadKind; title: string; blurb: ReactNode; picker: string; picked: PickedUpload | null; busy: boolean;
  onPick(kind: PackUploadKind, files: PickedFile[], label: string): void;
}): ReactElement {
  const { kind, title, blurb, picker, picked, busy, onPick } = props;
  const id = useId();
  const ofKind = picked !== null && picked.kind === kind;
  const onFolder = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    if (files.length === 0) return;
    const pickedFiles: PickedFile[] = files.map((f) => ({
      path: f.webkitRelativePath === '' ? f.name : f.webkitRelativePath, size: f.size, blob: async () => f,
    }));
    const first = pickedFiles[0]?.path ?? '';
    onPick(kind, pickedFiles, first.includes('/') ? first.slice(0, first.indexOf('/')) : 'the picked folder');
  };
  return (
    <div className="smart-upload" data-testid="upload-choice" data-kind={kind}>
      <h3 id={id}>{title}</h3>
      <p className="muted">{blurb}</p>
      <label className="field">
        <span>{picker}</span>
        <input type="file" {...{ webkitdirectory: '' }} multiple disabled={busy} aria-describedby={id} data-testid={`upload-input-${kind}`} onChange={onFolder} />
      </label>
      {ofKind && <p className="small">{pickText(picked!)}</p>}
    </div>
  );
}

/** The three ways to add a pack, each with one sentence, a folder picker of its own and the progress of the one running. */
export function UploadChoices(props: {
  picked: PickedUpload | null; busy: boolean; progress: PackUploadProgress | null; error: string | null;
  onPick(kind: PackUploadKind, files: PickedFile[], label: string): void;
  onUpload(kind: PackUploadKind): void; onStop(): void;
}): ReactElement {
  const { picked, busy, progress, error, onPick, onUpload, onStop } = props;
  return (
    <>
      <div className="row">
        <Choice
          kind={PACK_UPLOAD_KIND.SERVER}
          title="GTNH server folder (2.7 or newer)"
          blurb="Sends the mods, config and scripts of a GTNH 2.7 or newer server folder, and the server reads its recipes out of them; the worlds, backups, logs and crash reports are never sent."
          picker="Server folder"
          picked={picked}
          busy={busy}
          onPick={onPick}
        />
        <Choice
          kind={PACK_UPLOAD_KIND.NEI_MERGE}
          title="NEI dump: add to the active pack"
          blurb="Adds the recipes of an NEI dump you made in your own game to the pack the planner runs on, so it knows what your game crafts."
          picker="Dump folder"
          picked={picked}
          busy={busy}
          onPick={onPick}
        />
        <Choice
          kind={PACK_UPLOAD_KIND.NEI_STANDALONE}
          title="NEI dump: use on its own"
          blurb={<>Makes a pack of the dump alone: its recipes and item names, and nothing else. A fallback, when the full export fails on your pack.</>}
          picker="Dump folder"
          picked={picked}
          busy={busy}
          onPick={onPick}
        />
      </div>
      {picked !== null && (
        <div className="row">
          <button type="button" className="primary" disabled={busy || picked.pick.files.length === 0} data-testid="pack-upload-button" onClick={() => onUpload(picked.kind)}>
            {UPLOAD_BUTTON[picked.kind]}
          </button>
          {busy && <button type="button" className="small" data-testid="pack-upload-stop" onClick={onStop}>Stop upload</button>}
        </div>
      )}
      {busy && (progress === null ? <p className="muted" role="status">Starting the upload…</p> : (
        <div className="upload-status">
          <progress max={progress.bytesTotal} value={progress.bytesDone} aria-label="Upload progress" />
          <span className="muted">
            {`${formatNumber(progress.done)} of ${plural(progress.total, 'file')}, ${formatSize(progress.bytesDone)} of ${formatSize(progress.bytesTotal)} — sending ${progress.current}`}
          </span>
        </div>
      ))}
      {error !== null && <p className="error" role="alert">{error}</p>}
    </>
  );
}

/** What the page says when the server will not take an upload from this visitor; the server's rule, in its words. */
export const NO_UPLOAD_TEXT = 'Uploading is only allowed from this computer, or once a password is set (npm run set-password).';

/** The way to add a pack, for a visitor the server lets upload; for the rest, the rule that says why not. */
export function UploadSection(props: {
  canUpload: boolean; loading: boolean;
  picked: PickedUpload | null; busy: boolean; progress: PackUploadProgress | null; error: string | null;
  onPick(kind: PackUploadKind, files: PickedFile[], label: string): void;
  onUpload(kind: PackUploadKind): void; onStop(): void;
}): ReactElement {
  const { canUpload, loading, picked, busy, progress, error, onPick, onUpload, onStop } = props;
  if (canUpload) return <UploadChoices picked={picked} busy={busy} progress={progress} error={error} onPick={onPick} onUpload={onUpload} onStop={onStop} />;
  if (loading) return <p className="muted">Loading…</p>;
  return <p className="banner" role="status">{NO_UPLOAD_TEXT}</p>;
}

// ---- the job ----

/** The errors of a job before its warnings, so what stopped the export is read first. */
function issuesInOrder(issues: ExportJobStatus['issues']): ExportJobStatus['issues'] {
  return [...issues].sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
}

/**
 * The job the upload started: where it has got to, the newest lines of its log in a box that scrolls, what the export
 * reported (errors first), and the way to stop it while it runs.
 */
export function JobPanel(props: { job: ExportJobStatus | null; error: string | null; onCancel(): void }): ReactElement | null {
  const { job, error, onCancel } = props;
  const logId = useId();
  if (job === null && error === null) return null;
  const state = job === null ? null : JOB_STATE_TEXT[job.state];
  const issues = job === null ? [] : issuesInOrder(job.issues);
  return (
    <div className="upload-status" data-testid="job-panel">
      {job !== null && (
        <>
          <div className="row">
            <strong>{state}</strong>
            <span className="muted">{KIND_TEXT[job.kind]}</span>
            <span className="muted">{`started ${localTime(job.startedAt)}`}</span>
            {!jobHasEnded(job.state) && (
              <button type="button" className="small danger" data-testid="job-cancel" onClick={onCancel}>Cancel</button>
            )}
          </div>
          {job.exportId !== null && <p role="status">{`The pack ${job.exportId} is ready.`}</p>}
          <p className="muted small" id={logId}>Its log, newest at the bottom</p>
          <ul className="search-results" aria-labelledby={logId} data-testid="job-log">
            {job.log.slice(-LOG_LINES).map((line, i) => <li key={`${i}|${line}`}>{line}</li>)}
          </ul>
          {issues.length > 0 && (
            <div className="small" data-testid="job-issues">
              <strong>What the export reported</strong>
              <ul>
                {issues.map((issue, i) => (
                  <li key={`${i}|${issue.code}`} className={issue.level === 'error' ? 'error' : 'muted'}>{`${issue.code}: ${issue.text}`}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {error !== null && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

// ---- the page ----

/** The packs, and whether this visitor may add one. */
function usePacks(): { packs: PackSummary[] | null; canUpload: boolean; error: string | null; reload(): void } {
  const [state, setState] = useState<{ packs: PackSummary[] | null; canUpload: boolean; error: string | null }>({ packs: null, canUpload: false, error: null });
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    packsApi.list().then(
      (answer) => {
        if (live) setState({ packs: answer.packs, canUpload: answer.canUpload, error: null });
      },
      (err: unknown) => {
        if (live) setState((s) => ({ ...s, error: messageOf(err) }));
      },
    );
    return () => {
      live = false;
    };
  }, [asked]);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  return { ...state, reload };
}

interface UploadState { running: boolean; progress: PackUploadProgress | null; error: string | null }

const IDLE: UploadState = { running: false, progress: null, error: null };

export function PacksPage(): ReactElement {
  const { packs, canUpload, error, reload } = usePacks();
  const [picked, setPicked] = useState<PickedUpload | null>(null);
  const [upload, setUpload] = useState<UploadState>(IDLE);
  const [job, setJob] = useState<ExportJobStatus | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [activating, setActivating] = useState<Activation | null>(null);
  const stopper = useRef<AbortController | null>(null);

  useEffect(() => () => stopper.current?.abort(), []);

  const onPick = (kind: PackUploadKind, files: PickedFile[], label: string): void => {
    try {
      setPicked({ kind, label, pick: packPickOf(files, kind) });
      setUpload(IDLE);
    } catch (err) {
      setPicked(null);
      setUpload({ ...IDLE, error: messageOf(err) });
    }
  };

  /** Sends the picked folder, then follows the job it starts until it is done, failed or cancelled. */
  const onUpload = (kind: PackUploadKind): void => {
    if (picked === null || picked.pick.files.length === 0) return;
    const ac = new AbortController();
    stopper.current = ac;
    const items = picked.pick.files;
    setUpload({ ...IDLE, running: true });
    setJob(null);
    setJobError(null);
    showToast('Upload started');
    void (async (): Promise<void> => {
      let started: ExportJobStatus;
      try {
        started = await uploadPack(kind, items, packsApi, (progress) => setUpload((u) => ({ ...u, progress })), ac.signal);
      } catch (err) {
        setUpload({ ...IDLE, error: isAbort(err) ? 'Upload stopped. Nothing was sent.' : `The upload failed: ${messageOf(err)}` });
        if (stopper.current === ac) stopper.current = null;
        return;
      }
      setUpload(IDLE);
      setJob(started);
      try {
        const status = await followJob(started.jobId, packsApi, (s) => setJob(s), ac.signal);
        showToast(status.state === EXPORT_JOB_STATE.DONE ? 'The pack is ready' : `The export ${JOB_STATE_TEXT[status.state].toLowerCase()}`);
        reload();
      } catch (err) {
        // leaving the page aborts the follow, and a page that is gone has nothing to tell
        if (!isAbort(err)) setJobError(`Could not follow the export: ${messageOf(err)}`);
      } finally {
        if (stopper.current === ac) stopper.current = null;
      }
    })();
  };

  const onStop = (): void => stopper.current?.abort();

  const onActivate = (exportId: string): void => {
    setActivating({ exportId, busy: true, error: null });
    packsApi.activate(exportId).then(
      () => {
        setActivating(null);
        showToast('The pack is in use');
        reload();
      },
      (err: unknown) => setActivating({ exportId, busy: false, error: messageOf(err) }),
    );
  };

  const onCancel = (): void => {
    if (job === null) return;
    packsApi.cancel(job.jobId).then(() => setJobError(null), (err: unknown) => setJobError(`Could not cancel the export: ${messageOf(err)}`));
  };

  return (
    <main className="page packs-page">
      <h1>Packs</h1>
      <Section title="Packs">
        <p className="muted">
          A pack is one set of recipes: the mods of a GTNH server folder and what they craft, with an NEI dump's recipes added to it. Every project
          plans against the pack in use.
        </p>
        <PackList
          packs={packs}
          error={error}
          activating={activating}
          onAsk={(exportId) => setActivating({ exportId, busy: false, error: null })}
          onActivate={onActivate}
          onDismiss={() => setActivating(null)}
        />
      </Section>
      <Section title="Add a pack">
        <UploadSection
          canUpload={canUpload}
          loading={packs === null && error === null}
          picked={picked}
          busy={upload.running}
          progress={upload.progress}
          error={upload.error}
          onPick={onPick}
          onUpload={onUpload}
          onStop={onStop}
        />
      </Section>
      {(job !== null || jobError !== null) && (
        <Section title="Export">
          <JobPanel job={job} error={jobError} onCancel={onCancel} />
        </Section>
      )}
      <footer className="muted">
        <p>
          <a href={NEI_DUMP_DOC}>How to make an NEI dump</a>, and the <a href={MOD_PROFILES_DOC}>mod profiles</a> that say which mods a pack reads.
        </p>
      </footer>
    </main>
  );
}
