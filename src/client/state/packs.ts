// The Packs page's calls (architecture §7, §11.56): the packs the server holds, an upload's files sent one by one as a
// folder was picked, and the export job that works them into a pack. What the server refuses comes back as an ApiError
// carrying its own message — a 403's words ("Uploading is only allowed from this computer…") are shown as they were
// written, which `messageOf` already does.

import {
  EXPORT_JOB_STATE,
  NAME_HEADER,
  PACK_UPLOAD_KIND,
  type CreatePackUploadRequest,
  type CreatePackUploadResponse,
  type ExportJobState,
  type ExportJobStatus,
  type PacksResponse,
  type PackUploadKind,
} from '../../shared/types/api.ts';
import { ApiError, apiGet, apiPost } from '../api/client.ts';
import { getName } from './name.ts';

const PACKS = '/api/packs';
const UPLOADS = '/api/packs/uploads';
const JOBS = '/api/packs/jobs';

const uploadPath = (id: string): string => `${UPLOADS}/${encodeURIComponent(id)}`;
const jobPath = (id: string): string => `${JOBS}/${encodeURIComponent(id)}`;
const packPath = (exportId: string): string => `${PACKS}/${encodeURIComponent(exportId)}`;

/** The server's `{ error, message }` of a failed answer, as an ApiError (as the world upload's, whose body is bytes). */
async function errorOf(res: Response): Promise<ApiError> {
  let body: { error?: unknown; message?: unknown } | null = null;
  try {
    body = (await res.json()) as { error?: unknown; message?: unknown } | null;
  } catch {
    // not JSON (a proxy's error page, say)
  }
  const code = typeof body?.error === 'string' ? body.error : `http-${res.status}`;
  const message = typeof body?.message === 'string' ? body.message : `The server answered ${res.status}`;
  return new ApiError(res.status, code, message);
}

/** One file's bytes, sent as they are: the upload route reads the body as the file, so no JSON and no multipart. */
async function putBytes(path: string, body: Blob): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  const name = getName();
  if (name !== null) headers[NAME_HEADER] = encodeURIComponent(name);
  const res = await fetch(path, { method: 'PUT', headers, credentials: 'same-origin', body });
  if (!res.ok) throw await errorOf(res);
}

export const packsApi = {
  /** Every pack the server holds, newest first, and whether this visitor may upload one. */
  list: (): Promise<PacksResponse> => apiGet<PacksResponse>(PACKS),
  /** Opens an upload of `kind`; answers the id its files are sent against. */
  createUpload: async (kind: PackUploadKind): Promise<string> => {
    const body: CreatePackUploadRequest = { kind };
    return (await apiPost<CreatePackUploadResponse>(UPLOADS, body)).uploadId;
  },
  /** Stores one file (`rel` relative to the picked folder) in the upload. */
  putFile: async (uploadId: string, rel: string, body: Blob): Promise<void> => {
    await putBytes(`${uploadPath(uploadId)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`, body);
  },
  /** Closes the upload and starts the job that works its files into a pack. */
  complete: (uploadId: string): Promise<ExportJobStatus> => apiPost<ExportJobStatus>(`${uploadPath(uploadId)}/complete`, undefined),
  job: (jobId: string): Promise<ExportJobStatus> => apiGet<ExportJobStatus>(jobPath(jobId)),
  cancel: (jobId: string): Promise<void> => apiPost<void>(`${jobPath(jobId)}/cancel`, undefined),
  /** Makes `exportId` the pack every project plans against. */
  activate: (exportId: string): Promise<void> => apiPost<void>(`${packPath(exportId)}/activate`, undefined),
};

// ---- the picked folder ----

/** What a folder picked in this browser holds: each file's picked path (the folder's own name first), its size, and how to read it. */
export interface PickedFile { path: string; size: number; blob(): Promise<Blob> }
/** One file of an upload, the path the server stores it under (relative to the picked folder) and its bytes. */
export interface PackUploadItem { rel: string; size: number; blob(): Promise<Blob> }
/** What the pick of a folder gives an upload: the files it will send, their bytes, and how many the pick left out. */
export interface PackPick { files: PackUploadItem[]; bytes: number; skipped: number }

/**
 * A server folder's top-level entries the export never reads: the worlds and their dimensions, and what the server
 * writes as it runs (its backups, its logs, its crash reports). The export reads the mods, the config and the scripts.
 */
const SERVER_SKIP = /^(?:world|world_[^/]+|backups|logs|crash-reports)$/i;

/** True when a server folder's file is world data or server chatter, which no export reads. */
export function skipServerFile(serverRelative: string): boolean {
  return SERVER_SKIP.test(serverRelative.split('/')[0] ?? '');
}

/** The picked folder's own name with its slash, from the picked paths ('' when they carry no folder). */
export function pickedRoot(paths: readonly string[]): string {
  const first = paths.find((p) => p.includes('/'));
  return first === undefined ? '' : `${first.slice(0, first.indexOf('/'))}/`;
}

/**
 * What picking a folder of `kind` gives the upload: every file under the picked folder, a server folder without its
 * worlds, backups, logs and crash reports (`skipped` counts what was left out). The server says what a dump folder lacks.
 */
export function packPickOf(picked: readonly PickedFile[], kind: PackUploadKind): PackPick {
  const root = pickedRoot(picked.map((f) => f.path));
  const files: PackUploadItem[] = [];
  let skipped = 0;
  for (const f of picked) {
    const rel = f.path.startsWith(root) ? f.path.slice(root.length) : f.path;
    if (rel === '' || (kind === PACK_UPLOAD_KIND.SERVER && skipServerFile(rel))) {
      skipped += 1;
      continue;
    }
    files.push({ rel, size: f.size, blob: f.blob });
  }
  const bytes = files.reduce((n, f) => n + f.size, 0);
  return { files, bytes, skipped };
}

// ---- the upload ----

/** `current` is the file most recently started. */
export interface PackUploadProgress { done: number; total: number; bytesDone: number; bytesTotal: number; current: string }
type UploadApi = Pick<typeof packsApi, 'createUpload' | 'putFile' | 'complete'>;
type JobApi = Pick<typeof packsApi, 'job' | 'cancel'>;

/** A server folder is tens of thousands of small files, so more are in flight than a world upload keeps. */
const IN_FLIGHT = 6;

function abortError(): DOMException {
  return new DOMException('The upload was stopped', 'AbortError');
}

/** `work`, or an AbortError as soon as `signal` aborts (what is in flight then finishes unseen). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Sends `items` as one upload of `kind` and answers the job its completion started. Rejects with an AbortError when
 * `signal` aborts (no file is started after that and the upload is never completed), and with "<rel>: <reason>" when a
 * file cannot be read or stored — the server's own words, so a 403 says what it wrote.
 */
export async function uploadPack(
  kind: PackUploadKind,
  items: readonly PackUploadItem[],
  api: UploadApi,
  onProgress: (p: PackUploadProgress) => void,
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  if (items.length === 0) throw new Error('The picked folder has nothing to send');
  if (signal?.aborted === true) throw abortError();
  const progress: PackUploadProgress = { done: 0, total: items.length, bytesDone: 0, bytesTotal: items.reduce((n, i) => n + i.size, 0), current: '' };
  let failed = false;
  const halted = (): boolean => failed || signal?.aborted === true;
  const report = (): void => {
    if (!halted()) onProgress({ ...progress });
  };

  const send = async (uploadId: string, item: PackUploadItem): Promise<void> => {
    progress.current = item.rel;
    report();
    try {
      await api.putFile(uploadId, item.rel, await item.blob());
    } catch (err) {
      failed = true;
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${item.rel}: ${reason}`, { cause: err });
    }
    progress.done += 1;
    progress.bytesDone += item.size;
    report();
  };

  const run = async (): Promise<ExportJobStatus> => {
    const uploadId = await api.createUpload(kind);
    if (halted()) throw abortError();
    let next = 0;
    const lane = async (): Promise<void> => {
      while (!halted() && next < items.length) await send(uploadId, items[next++]!);
    };
    await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, lane));
    if (halted()) throw abortError();
    return api.complete(uploadId);
  };
  return untilAborted(run(), signal);
}

// ---- the job ----

/** How often the page asks a running job how far it has got. */
export const JOB_POLL_MS = 2000;

/** What a state is called on the page, in the words of what the job is doing. */
export const JOB_STATE_TEXT: Record<ExportJobState, string> = {
  [EXPORT_JOB_STATE.QUEUED]: 'Queued',
  [EXPORT_JOB_STATE.UPLOADING]: 'Uploading',
  [EXPORT_JOB_STATE.CLONING]: 'Copying the server folder',
  [EXPORT_JOB_STATE.EXPORTING]: 'Exporting recipes',
  [EXPORT_JOB_STATE.CHECKING]: 'Checking the export',
  [EXPORT_JOB_STATE.TEXTURES]: 'Extracting textures',
  [EXPORT_JOB_STATE.DONE]: 'Done',
  [EXPORT_JOB_STATE.FAILED]: 'Failed',
  [EXPORT_JOB_STATE.CANCELLED]: 'Cancelled',
};

/** What an upload of `kind` is called, in its job's title. */
export const KIND_TEXT: Record<PackUploadKind, string> = {
  [PACK_UPLOAD_KIND.SERVER]: 'server folder',
  [PACK_UPLOAD_KIND.NEI_MERGE]: 'NEI dump added to the active pack',
  [PACK_UPLOAD_KIND.NEI_STANDALONE]: 'NEI dump on its own',
};

/** True when the job is over: done, failed or cancelled, so there is nothing left to follow. */
export function jobHasEnded(state: ExportJobState): boolean {
  return state >= EXPORT_JOB_STATE.DONE;
}

/** Resolves after `ms`, or with an AbortError when `signal` aborts first. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Asks `api` for `jobId` at once and then every JOB_POLL_MS, telling `onStatus` each answer, until the job is done,
 * failed or cancelled (which it also answers), or `signal` aborts (an AbortError, the page gone).
 */
export async function followJob(
  jobId: string,
  api: JobApi,
  onStatus: (status: ExportJobStatus) => void,
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  for (;;) {
    const status = await api.job(jobId);
    if (signal?.aborted === true) throw abortError();
    onStatus(status);
    if (jobHasEnded(status.state)) return status;
    await sleep(JOB_POLL_MS, signal);
  }
}
