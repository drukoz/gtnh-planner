// The Packs routes (architecture §7, §11.56; task U1b): the packs this server holds, uploads of a GTNH server folder or
// of an NEI dump, the export job an upload starts, cancelling it, and switching the pack the planner runs on.
//
// An uploaded server folder is a folder of jars this computer is asked to run, so every route here that takes a folder,
// completes an upload, cancels a job or switches a pack answers 403 to a visitor who is neither in front of this computer
// (a loopback address) nor in a server with the password on — `canUploadPacks`, the same rule `GET /api/packs` reports as
// `canUpload`, so the page says it before anyone picks a folder. Normal auth applies on top: these routes need the session
// cookie like every other route.
//
// Errors are `HttpError`s (ledger ruling D-R5): a `PackUploadError` or `SourceError` keeps its status, an
// `ExportJobsError` is a 409 when a job is already running and a 400 otherwise, a `ConfigError` a 400; anything else goes
// to server.ts, which logs it and answers a generic 500.

import {
  PACK_UPLOAD_KIND, type CreatePackUploadResponse, type ExportJobStatus, type PacksResponse, type PackUploadKind,
} from '../../../shared/types/api.ts';
import type { AppContext } from '../../app.ts';
import { ConfigError, NoActiveExportError } from '../../config.ts';
import { ExportJobsError } from '../../export/jobs.ts';
import {
  activatePack, canUploadPacks, cancelPackJob, completePackUpload, createPackUpload, listPacks, packJobStatus,
  PACK_CHANGE_DENIED, PackUploadError, PACK_UPLOAD_DENIED, storePackFile,
} from '../../packs/uploads.ts';
import { SourceError } from '../../world/sources.ts';
import { clientGone, codeOf, declaredLength, HttpError, readJson, sendJson, type Handler, type Route } from '../router.ts';

/** A job id: a UUID from `ExportJobs`, or `dump_<upload id>` from a dump upload. */
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const KINDS: readonly number[] = Object.values(PACK_UPLOAD_KIND);
const isKind = (value: unknown): value is PackUploadKind => typeof value === 'number' && KINDS.includes(value);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function badRequest(message: string): HttpError {
  return new HttpError(400, 'bad-request', message);
}

/** `handler` with the errors of this module answered; other errors pass on to server.ts. */
function guarded(handler: Handler): Handler {
  return async (req, res, params, ctx) => {
    try {
      await handler(req, res, params, ctx);
    } catch (err) {
      if (err instanceof PackUploadError || err instanceof SourceError) {
        throw new HttpError(err.status, codeOf(err.status), err.message);
      }
      if (err instanceof ExportJobsError) {
        const running = /already running/.test(err.message);
        throw new HttpError(running ? 409 : 400, codeOf(running ? 409 : 400), err.message);
      }
      if (err instanceof ConfigError || err instanceof NoActiveExportError || err instanceof RangeError) throw badRequest(err.message);
      throw err;
    }
  };
}

/**
 * The job id of a route, checked as a folder-name-shaped id before anything looks it up.
 */
function jobOf(params: Record<string, string>): string {
  const jobId = params.jobId!;
  if (!JOB_ID_RE.test(jobId)) throw new HttpError(400, 'bad-request', `Not a job id: ${JSON.stringify(jobId)}`);
  return jobId;
}

export function packsRoutes(app: AppContext): Route[] {
  /**
   * `handler`, for the routes a stranger must not reach: this computer's jars, this computer's export jobs, this group's
   * pack. `message` says what is not allowed, in the words the Packs page shows.
   */
  function privileged(message: string, handler: Handler): Handler {
    return async (req, res, params, ctx) => {
      if (!canUploadPacks(app.config, ctx.ip)) throw new HttpError(403, 'no-password', message);
      await handler(req, res, params, ctx);
    };
  }

  const routes: Route[] = [
    {
      // Every pack in `data/export`, newest first, and whether this visitor may upload one. Listing loads nothing.
      method: 'GET', path: '/api/packs',
      handler: async (_req, res, _params, ctx) => {
        const answer: PacksResponse = { packs: await listPacks(app.config), canUpload: canUploadPacks(app.config, ctx.ip) };
        sendJson(res, 200, answer);
      },
    },
    {
      method: 'POST', path: '/api/packs/uploads',
      handler: async (req, res, _params, ctx) => {
        const body = await readJson<unknown>(req);
        const kind = isRecord(body) ? body.kind : undefined;
        if (!isKind(kind)) {
          throw badRequest(`kind must be ${PACK_UPLOAD_KIND.SERVER} (a server folder), ${PACK_UPLOAD_KIND.NEI_MERGE} ` +
            `(a dump added to the pack in use) or ${PACK_UPLOAD_KIND.NEI_STANDALONE} (a dump of its own)`);
        }
        const answer: CreatePackUploadResponse = { uploadId: await createPackUpload(app.config, kind, ctx.me) };
        sendJson(res, 200, answer);
      },
    },
    {
      // params['*'] was decoded once by the router (architecture §11.17) and is used as given: the upload's own path
      // check accepts only a relative path inside the upload's folder, so nothing is written outside it.
      method: 'PUT', path: '/api/packs/uploads/:uploadId/files/*',
      handler: async (req, res, params) => {
        try {
          await storePackFile(app.config, params.uploadId!, params['*']!, req, declaredLength(req));
        } catch (err) {
          if (clientGone(res)) return;   // storeUploadFile has removed the part file
          throw err;
        }
        res.writeHead(204).end();
      },
    },
    {
      // The job the page then follows: a server folder's export job, or the dump upload, which is over by now.
      method: 'POST', path: '/api/packs/uploads/:uploadId/complete',
      handler: async (_req, res, params) => {
        sendJson(res, 200, await completePackUpload(app, params.uploadId!) satisfies ExportJobStatus);
      },
    },
    {
      method: 'GET', path: '/api/packs/jobs/:jobId',
      handler: async (_req, res, params) => {
        const status = packJobStatus(app, jobOf(params));
        if (status === null) throw new HttpError(404, 'not-found', `No export job ${params.jobId}`);
        sendJson(res, 200, status satisfies ExportJobStatus);
      },
    },
    {
      method: 'POST', path: '/api/packs/jobs/:jobId/cancel',
      handler: async (_req, res, params) => {
        const jobId = jobOf(params);
        const answer = cancelPackJob(app, jobId);
        if (answer === 'unknown') throw new HttpError(404, 'not-found', `No export job ${jobId}`);
        if (answer === 'finished') throw new HttpError(409, 'conflict', `Job ${jobId} is over; there is nothing left to stop.`);
        res.writeHead(204).end();
      },
    },
    {
      method: 'POST', path: '/api/packs/:exportId/activate',
      handler: async (_req, res, params) => {
        await activatePack(app, params.exportId!);
        res.writeHead(204).end();
      },
    },
  ];

  // Listing and job status answer to anyone logged in: they read nothing of the visitor's computer and change nothing.
  // Everything else here takes a folder of jars, ends an export, or moves the group onto another pack.
  const open = new Set(['GET /api/packs', 'GET /api/packs/jobs/:jobId']);
  const changingPack = new Set(['POST /api/packs/:exportId/activate']);
  return routes.map((route) => {
    const handler = guarded(route.handler);
    const key = `${route.method} ${route.path}`;
    if (open.has(key)) return { ...route, handler };
    return { ...route, handler: privileged(changingPack.has(key) ? PACK_CHANGE_DENIED : PACK_UPLOAD_DENIED, handler) };
  });
}
