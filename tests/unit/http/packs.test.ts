// The Packs routes (task U1b): the pack list, the three kinds of upload, the export job a server folder starts, dump
// merges, a dump of its own, switching packs, and the rule that only this computer — or a server with the password on —
// may hand this computer a folder of jars.
//
// No real export runs here: the app's `exportJobs` is a real `ExportJobs` with a fake pipeline, and every pack and dump is
// synthetic (`make-export.ts`, `make-nei-dump.ts`). Most of it runs the route table on a plain server (`serveRoutes`),
// because that is how a test sends a request from a stranger's address; the real server, the session cookie and the
// loopback address come from `startTestServer`. Everything is written under a temporary folder, and
// `GTNH_PLANNER_CONFIG` points there, so no test touches the repo's `data/`.

import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeExport, type ExportSpec } from '../../helpers/make-export.ts';
import { makeNeiDump, type NeiDumpSpec } from '../../helpers/make-nei-dump.ts';
import { serveRoutes } from '../../helpers/serve-routes.ts';
import { startTestServer, type TestResponse, type TestServer } from '../../helpers/test-server.ts';
import { createApp, type AppContext } from '../../../src/server/app.ts';
import { DEFAULT_CONFIG, loadConfig, saveConfig, type AppConfig } from '../../../src/server/config.ts';
import { ExportJobs, type ExportPipelineRunner } from '../../../src/server/export/jobs.ts';
import type { ExportPipelineOptions, ExportPipelineResult } from '../../../src/server/export/pipeline.ts';
import { packsRoutes } from '../../../src/server/http/routes/packs.ts';
import { MARKER_OK } from '../../../src/server/pack/format.ts';
import { NEI_DUMP_FORMAT, NEI_FILES, NEI_SUBDIR } from '../../../src/server/pack/nei-format.ts';
import { EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type PackUploadKind } from '../../../src/shared/types/api.ts';

/** The words the server answers a 403 with; the Packs page shows them as they were written. */
const NO_UPLOAD = 'Uploading is only allowed from this computer, or once a password is set (npm run set-password).';
const NO_CHANGE = 'Changing packs is only allowed from this computer, or once a password is set (npm run set-password).';
/** TEST-NET-3: an address that is nobody's own machine. */
const STRANGER = '203.0.113.7';

const report = { ok: true, issues: [], pack: null, summary: 'items 2 · recipes 1' };

/** One app, its route table on a plain server, and the folders it writes to. */
interface Box {
  app: AppContext;
  config: AppConfig;
  dir: string;
  dataDir: string;
  configFile: string;
  jobs: ExportJobs;
  /** What each fake export run was called with, in start order. */
  calls: ExportPipelineOptions[];
  /** How often the asset service was told to drop what it cached. */
  readonly resets: number;
  url: string;
  get(path: string): Promise<TestResponse>;
  post(path: string, body?: unknown): Promise<TestResponse>;
  put(path: string, body: string | Buffer): Promise<TestResponse>;
  close(): Promise<void>;
}

const boxes = new Set<Box>();

/**
 * An app with a temporary data folder and a fake pipeline: `opts.ip` is the address every request seems to come from and
 * `opts.requirePassword` the server's setting, `opts.activeExportId` the pack in use. The settings file holds the same
 * config, so an activation writes there and a test reads it back.
 */
async function box(
  opts: { ip?: string; requirePassword?: boolean; activeExportId?: string | null; run?: ExportPipelineRunner } = {},
): Promise<Box> {
  const dir = await mkdtemp(join(tmpdir(), 'gp-packs-'));
  const dataDir = join(dir, 'data');
  const configFile = join(dataDir, 'config.json');
  const config: AppConfig = {
    ...DEFAULT_CONFIG, dataDir, activeExportId: opts.activeExportId ?? null, requirePassword: opts.requirePassword ?? false,
  };
  saveConfig(config, configFile);
  vi.stubEnv('GTNH_PLANNER_CONFIG', configFile);
  const app = createApp(config);
  const calls: ExportPipelineOptions[] = [];
  const resets = { n: 0 };
  const jobs = new ExportJobs({
    config, configFile, lockFile: join(dir, 'export.lock'), newJobId: () => `job${calls.length + 1}`,
    resetAssets: () => { resets.n++; },
    run: opts.run ?? (async (options) => { calls.push(options); return { exportId: 'e2', report } satisfies ExportPipelineResult; }),
  });
  app.exportJobs = jobs;
  app.services.assetsReset = () => { resets.n++; };
  const served = await serveRoutes(packsRoutes(app), opts.ip === undefined ? {} : { ip: opts.ip });

  const send = (path: string, init: { method?: string; body?: unknown } = {}): Promise<TestResponse> => {
    const headers: Record<string, string> = {};
    let body: string | Uint8Array | undefined;
    if (typeof init.body === 'string' || init.body instanceof Buffer) body = init.body;   // an uploaded file, as sent
    else if (init.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.body); }
    return fetch(`${served.url}${path}`, { method: init.method ?? 'GET', headers, body }) as Promise<TestResponse>;
  };

  const open: Box = {
    app, config, dir, dataDir, configFile, jobs, calls,
    get resets() { return resets.n; },
    url: served.url,
    get: (path) => send(path),
    post: (path, body) => send(path, { method: 'POST', body }),
    put: (path, body) => send(path, { method: 'PUT', body }),
    close: async () => { boxes.delete(open); await served.close(); app.db.close(); },
  };
  boxes.add(open);
  return open;
}

afterEach(async () => {
  for (const b of [...boxes]) await b.close();
  vi.unstubAllEnvs();
});

/** The export of these tests: one GT recipe of two ingots, one recipe map. */
function exportSpec(): ExportSpec {
  return {
    items: [
      { id: 'minecraft:iron_ingot', m: 0, dn: 'Iron Ingot' },   // 0
      { id: 'minecraft:gold_ingot', m: 0, dn: 'Gold Ingot' },   // 1
    ],
    recipeMaps: [{ id: 'gt.recipe.macerator', dn: 'Pulverization', amps: 1 }],
    recipesGt: [{ map: 0, in: [[0, 1]], out: [[1, 1]], fin: [], fout: [], eut: 2, dur: 100 }],
  };
}

/**
 * A dump of one mod handler's recipe of an item the export knows. A vanilla crafting recipe would not do: the merge
 * leaves out the handlers the export already covers, and every export has crafting.
 */
function dumpSpec(): NeiDumpSpec {
  return {
    items: [{ id: 'minecraft:gold_ingot', m: 0, dn: 'Gold Ingot' }, { id: 'modA:pulverizer', m: 0, dn: 'Mod Pulverizer' }],
    handlers: [{
      id: 'moda:pulverizer', handler: 'moda.client.PulverizerHandler', mod: 'ModA', dn: 'Mod Pulverizer',
      energy: 2, catalysts: [1], recipes: 1,
    }],
    machines: [{ item: 1, name: 'Mod Pulverizer', tier: 2, voltage: 64, amps: 1, kind: 'basic' }],
    recipes: [{ handler: 'moda:pulverizer', in: [[0, 1]], out: [[1, 1]], fin: [], fout: [], eut: 8, dur: 100 }],
  };
}

/** `b`'s active export, written as `spec`, in its folder and in the settings file. */
async function makeActiveExport(b: Box, exportId: string, spec: ExportSpec = exportSpec()): Promise<string> {
  const dir = join(b.dataDir, 'export', exportId);
  await makeExport(dir, spec);
  b.config.activeExportId = exportId;
  saveConfig(b.config, b.configFile);
  return dir;
}

/** Every file of the dump in `dir`, keyed by the name it has in the dump folder — what the browser sends. A file the
 *  test left out of the dump (`omitFiles`) is simply not sent. */
async function dumpFiles(dir: string): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = {};
  for (const key of Object.keys(NEI_FILES) as (keyof typeof NEI_FILES)[]) {
    const file = await readFile(join(dir, NEI_FILES[key])).catch(() => null);
    if (file !== null) files[NEI_FILES[key]] = file;
  }
  return files;
}

/** Starts an upload of `kind`, sends it `files` one by one, and answers its id. */
async function upload(b: Box, kind: PackUploadKind, files: Record<string, string | Buffer>): Promise<string> {
  const created = await b.post('/api/packs/uploads', { kind });
  expect(created.status).toBe(200);
  const { uploadId } = await created.json();
  for (const [rel, body] of Object.entries(files)) {
    const sent = await b.put(`/api/packs/uploads/${uploadId}/files/${rel}`, body);
    expect(sent.status, `PUT ${rel}`).toBe(204);
  }
  return uploadId;
}

const serverFiles = (): Record<string, string | Buffer> => ({
  'server.properties': 'level-name=world\nmotd=a group server\n',
  'mods/gregtech.jar': Buffer.from('not a jar, a test'),
  'config/gregtech.cfg': 'key=value\n',
});

const exists = (path: string): Promise<boolean> => readFile(path).then(() => true, () => false);

/** The text of the dump manifest of the export `exportId`. */
const dumpManifestOf = async (b: Box, exportId: string): Promise<string> =>
  readFile(join(b.dataDir, 'export', exportId, NEI_SUBDIR, NEI_FILES.manifest), 'utf8');

describe('GET /api/packs', () => {
  it('lists the exports that finished and the dumps, newest first, from their manifests', async () => {
    const b = await box({ activeExportId: 'e2' });
    await makeExport(join(b.dataDir, 'export', 'e1'), exportSpec());
    await makeExport(join(b.dataDir, 'export', 'e2'), { ...exportSpec(), manifest: { exportedAt: '2026-11-02T12:00:00Z' } });
    await makeNeiDump(join(b.dataDir, 'export', 'e2', NEI_SUBDIR), { ...dumpSpec(), manifest: { dumpId: 'e2' } });
    await makeNeiDump(join(b.dataDir, 'export', 'nei_2.9.0'), { ...dumpSpec(), manifest: { dumpId: '2.9.0', dumpedAt: '2026-11-03T12:00:00Z' } });
    // the three folders of `data/export` that are not packs
    await makeExport(join(b.dataDir, 'export', 'failed'), { ...exportSpec(), marker: 'EXPORT_FAILED' });
    await mkdir(join(b.dataDir, 'export', 'halfway'), { recursive: true });
    await writeFile(join(b.dataDir, 'export', 'halfway', 'manifest.json'), '{ "format": ');
    await mkdir(join(b.dataDir, 'export', 'no-manifest'), { recursive: true });

    const answer = await (await b.get('/api/packs')).json();
    expect(answer.packs.map((p: any) => p.exportId)).toEqual(['nei_2.9.0', 'e2', 'e1']);
    expect(answer.packs[1]).toEqual({
      exportId: 'e2', active: true, packVersion: '2.9.0-RC-1', gtVersion: '5.09.54.183',
      exportedAt: '2026-11-02T12:00:00Z', mods: 2, recipes: 2,
      nei: { dumpId: 'e2', handlers: 1, recipes: 1 }, standalone: false,
    });
    expect(answer.packs[2]).toMatchObject({ exportId: 'e1', active: false, recipes: 1, nei: null, standalone: false });
    expect(answer.packs[0]).toMatchObject({
      exportId: 'nei_2.9.0', active: false, packVersion: 'NEI 2.9.0', gtVersion: '5.09.54.183',
      exportedAt: '2026-11-03T12:00:00Z', recipes: 1, standalone: true,
    });
  });

  it('says whether this visitor may upload', async () => {
    const canUpload = async (opts: { ip?: string; requirePassword?: boolean } = {}): Promise<boolean> =>
      (await (await (await box(opts)).get('/api/packs')).json()).canUpload;
    expect(await canUpload()).toBe(true);   // serveRoutes: this computer
    expect(await canUpload({ ip: STRANGER })).toBe(false);
    expect(await canUpload({ ip: STRANGER, requirePassword: true })).toBe(true);
  });
});

describe('who may hand this computer a folder of jars', () => {
  it('answers 403 to a stranger while the password is off, and changes nothing', async () => {
    const b = await box({ ip: STRANGER, activeExportId: 'e1' });
    await makeActiveExport(b, 'e1');
    for (const [path, body] of [
      ['/api/packs/uploads', { kind: PACK_UPLOAD_KIND.SERVER }],
      ['/api/packs/uploads/00000000000000000000000000000000/complete', undefined],
      ['/api/packs/jobs/job1/cancel', undefined],
    ] as const) {
      const r = await b.post(path, body);
      expect([r.status, path, (await r.json()).message]).toEqual([403, path, NO_UPLOAD]);
    }
    const put = await b.put('/api/packs/uploads/00000000000000000000000000000000/files/mods/a.jar', 'x');
    expect([put.status, (await put.json()).message]).toEqual([403, NO_UPLOAD]);
    const activate = await b.post('/api/packs/e1/activate');
    expect([activate.status, (await activate.json()).message]).toEqual([403, NO_CHANGE]);
    expect((await loadConfig(b.configFile)).activeExportId).toBe('e1');   // the stranger moved nobody
  });

  it('leaves a stranger the list and the job log, and lets them in once the password is on', async () => {
    const b = await box({ ip: STRANGER });
    expect((await b.get('/api/packs')).status).toBe(200);
    expect((await b.get('/api/packs/jobs/job1')).status).toBe(404);   // open, and unknown
    expect((await b.post('/api/packs/uploads', { kind: PACK_UPLOAD_KIND.SERVER })).status).toBe(403);

    const withPassword = await box({ ip: STRANGER, requirePassword: true });
    expect((await withPassword.post('/api/packs/uploads', { kind: PACK_UPLOAD_KIND.SERVER })).status).toBe(200);
  });

  it('lets this computer in over the loopback address with the password off', async () => {
    const s: TestServer = await startTestServer({ requirePassword: false });
    try {
      expect((await (await s.request('/api/packs')).json()).canUpload).toBe(true);
      const created = await s.request('/api/packs/uploads', { method: 'POST', body: { kind: PACK_UPLOAD_KIND.NEI_STANDALONE } });
      expect(created.status).toBe(200);
      expect((await created.json()).uploadId).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await s.close();
    }
  });

  it('asks for the session cookie like every other route', async () => {
    const s: TestServer = await startTestServer();
    try {
      expect((await s.request('/api/packs', { cookie: null })).status).toBe(401);
      expect((await s.request('/api/packs/uploads', { method: 'POST', body: { kind: 0 }, cookie: null })).status).toBe(401);
      expect((await s.request('/api/packs/e1/activate', { method: 'POST', cookie: null })).status).toBe(401);
      expect((await s.request('/api/packs')).status).toBe(200);   // and the cookie of the login answers it
    } finally {
      await s.close();
    }
  });
});

describe('a server folder upload', () => {
  it('lands in data/servers/<id> and starts an export job for it', async () => {
    const b = await box();
    const uploadId = await upload(b, PACK_UPLOAD_KIND.SERVER, serverFiles());
    const serverDir = join(b.dataDir, 'servers', uploadId);
    expect(await readFile(join(serverDir, 'mods', 'gregtech.jar'), 'utf8')).toBe('not a jar, a test');

    const done = await b.post(`/api/packs/uploads/${uploadId}/complete`);
    expect(done.status).toBe(200);
    const job = await done.json();
    expect([job.jobId, job.kind, job.exportId, job.state]).toEqual(['job1', PACK_UPLOAD_KIND.SERVER, null, EXPORT_JOB_STATE.QUEUED]);

    await b.jobs.idle();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.server).toBe(serverDir);
    const after = await (await b.get('/api/packs/jobs/job1')).json();
    expect([after.state, after.exportId]).toEqual([EXPORT_JOB_STATE.DONE, 'e2']);
    expect(after.log.join('\n')).toContain(`Export job job1 for ${serverDir}`);
  });

  it('leaves out the world, the backups, the logs and the player files, as the export clone does', async () => {
    const b = await box();
    const uploadId = await upload(b, PACK_UPLOAD_KIND.SERVER, {
      ...serverFiles(),
      'world/region/r.0.0.mca': Buffer.from('a region'),
      'logs/latest.log': 'the server said hello\n',
      'backups/world-2026.zip': Buffer.from('a backup'),
      'usercache.json': '[]',
      'ops.json': '[]',
      'startserver.sh': '#!/bin/sh\njava -jar forge.jar\n',
      'World-2.9.0.zip': Buffer.from('the pack zip'),
      'config/worldedit/worldedit.properties': 'a config inside config/\n',
    });
    const serverDir = join(b.dataDir, 'servers', uploadId);
    expect(await readFile(join(serverDir, 'config', 'worldedit', 'worldedit.properties'), 'utf8'))
      .toBe('a config inside config/\n');
    for (const dropped of ['world/region/r.0.0.mca', 'logs/latest.log', 'backups/world-2026.zip', 'usercache.json',
      'ops.json', 'startserver.sh', 'World-2.9.0.zip']) {
      expect(await exists(join(serverDir, dropped)), dropped).toBe(false);
    }
  });

  it('refuses a path that leaves the upload, an unknown id, and a folder that is no server folder', async () => {
    const b = await box();
    const uploadId = await upload(b, PACK_UPLOAD_KIND.SERVER, serverFiles());
    for (const rel of ['..%2fescape', '%2fetc%2fpasswd', 'mods%5cbad.jar', 'mods//a.jar']) {
      const r = await b.put(`/api/packs/uploads/${uploadId}/files/${rel}`, 'x');
      expect([r.status, rel, (await r.json()).message]).toEqual([400, rel, expect.stringContaining('Not a path inside the upload')]);
    }
    expect((await b.put('/api/packs/uploads/deadbeef/files/mods/a.jar', 'x')).status).toBe(404);
    expect((await b.post('/api/packs/uploads/deadbeef/complete')).status).toBe(404);

    const empty = await upload(b, PACK_UPLOAD_KIND.SERVER, { 'README.txt': 'no mods here\n' });
    const noMods = await b.post(`/api/packs/uploads/${empty}/complete`);
    expect([noMods.status, (await noMods.json()).message]).toEqual([400, 'The upload is not a GTNH server folder: it has no mods folder.']);
    expect(b.calls).toHaveLength(0);   // nothing was queued
  });

  it('cancels a job that runs, and answers 409 to one that is over', async () => {
    const gate = new Promise<void>(() => {});   // an export that runs until the job is cancelled
    const b = await box({
      run: async (options, hooks) => {
        b.calls.push(options);
        await new Promise<void>((done, fail) => {
          hooks.signal?.addEventListener('abort', () => fail(new Error('the export was cancelled')), { once: true });
          gate.then(done, fail);
        });
        return { exportId: 'e2', report };
      },
    });
    const uploadId = await upload(b, PACK_UPLOAD_KIND.SERVER, serverFiles());
    expect((await b.post(`/api/packs/uploads/${uploadId}/complete`)).status).toBe(200);
    expect((await b.post('/api/packs/jobs/job1/cancel')).status).toBe(204);
    await b.jobs.idle();
    expect((await (await b.get('/api/packs/jobs/job1')).json()).state).toBe(EXPORT_JOB_STATE.CANCELLED);
    const again = await b.post('/api/packs/jobs/job1/cancel');
    expect([again.status, (await again.json()).message]).toEqual([409, 'Job job1 is over; there is nothing left to stop.']);
    expect((await b.post('/api/packs/jobs/nope/cancel')).status).toBe(404);
    expect((await b.post('/api/packs/jobs/not%20a%20job/cancel')).status).toBe(400);
  });
});

describe('an NEI dump added to the pack in use', () => {
  it('loads into the active export, and the pack gains its recipe', async () => {
    const b = await box();
    const exportDir = await makeActiveExport(b, 'e1');
    expect((await b.app.pack()).recipes).toHaveLength(1);

    const dump = await makeNeiDump(join(b.dir, 'dump'), dumpSpec());
    const uploadId = await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, await dumpFiles(dump));
    const done = await b.post(`/api/packs/uploads/${uploadId}/complete`);
    expect(done.status).toBe(200);
    const job = await done.json();
    expect([job.jobId, job.kind, job.state, job.exportId]).toEqual([`dump_${uploadId}`, PACK_UPLOAD_KIND.NEI_MERGE, EXPORT_JOB_STATE.DONE, 'e1']);
    expect(job.log.join('\n')).toContain('added the dump to the pack in use (e1)');

    expect(await dumpManifestOf(b, 'e1')).toContain(`"dumpId": "dump"`);
    expect((await b.app.pack()).recipes).toHaveLength(2);
    expect(b.resets).toBe(1);
    expect((await readdir(exportDir)).filter((name) => name.startsWith('.'))).toEqual([]);   // no staging left behind
    expect((await (await b.get('/api/packs')).json()).packs[0])
      .toMatchObject({ exportId: 'e1', active: true, recipes: 2, nei: { dumpId: 'dump', handlers: 1, recipes: 1 } });
  });

  it('follows a dump upload as a job that is over', async () => {
    const b = await box();
    await makeActiveExport(b, 'e1');
    const uploadId = await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, await dumpFiles(await makeNeiDump(join(b.dir, 'dump'), dumpSpec())));
    await b.post(`/api/packs/uploads/${uploadId}/complete`);
    const job = await (await b.get(`/api/packs/jobs/dump_${uploadId}`)).json();
    expect([job.state, job.exportId]).toEqual([EXPORT_JOB_STATE.DONE, 'e1']);
    expect((await b.post(`/api/packs/jobs/dump_${uploadId}/cancel`)).status).toBe(409);
  });

  it('replaces the dump that was there, and keeps it when the new dump does not load', async () => {
    const b = await box();
    const exportDir = await makeActiveExport(b, 'e1');
    const first = await dumpFiles(await makeNeiDump(join(b.dir, 'd1'), { ...dumpSpec(), manifest: { dumpId: 'first' } }));
    expect((await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, first)}/complete`)).status).toBe(200);
    expect(await dumpManifestOf(b, 'e1')).toContain('first');

    // a second dump, of the same file names and its own id: the export ends with it
    const second = await dumpFiles(await makeNeiDump(join(b.dir, 'd2'), { ...dumpSpec(), manifest: { dumpId: 'second' } }));
    expect((await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, second)}/complete`)).status).toBe(200);
    expect(await dumpManifestOf(b, 'e1')).toContain('second');
    expect((await b.app.pack()).recipes).toHaveLength(2);

    // a dump with a file missing, and one whose items are unreadable: 400, and the pack keeps the second dump
    const broken = await dumpFiles(await makeNeiDump(join(b.dir, 'd3'), { ...dumpSpec(), manifest: { dumpId: 'broken' }, omitFiles: ['recipes'] }));
    const missing = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, broken)}/complete`);
    expect([missing.status, (await missing.json()).message]).toEqual([400, expect.stringContaining('is missing')]);
    const unreadable = { ...second, [NEI_FILES.items]: Buffer.from('not gzip at all') };
    const bad = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, unreadable)}/complete`);
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toContain('does not load into the pack in use');
    expect(await dumpManifestOf(b, 'e1')).toContain('second');
    expect(await exists(join(exportDir, NEI_SUBDIR, NEI_FILES.items))).toBe(true);
    expect((await readdir(exportDir)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('refuses a dump that is no dump, and a merge with no pack in use', async () => {
    const b = await box();
    const notDump = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, { 'manifest.json': '{"format":"x"}' })}/complete`);
    expect([notDump.status, (await notDump.json()).message]).toEqual([400, expect.stringContaining('Not an NEI dump')]);

    const ready = await dumpFiles(await makeNeiDump(join(b.dir, 'dump'), dumpSpec()));
    const noPack = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, ready)}/complete`);
    expect([noPack.status, (await noPack.json()).message]).toEqual([400,
      'There is no pack in use to add a dump to. Upload a server folder first, or send the dump as a pack of its own.']);

    // an active export that is not on disk is the same 400
    b.config.activeExportId = 'gone';
    const gone = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_MERGE, ready)}/complete`);
    expect([gone.status, (await gone.json()).message]).toEqual([400, expect.stringContaining('is not in')]);
  });
});

describe('an NEI dump of its own', () => {
  it('becomes a pack in data/export and is switched to', async () => {
    const b = await box();
    await makeActiveExport(b, 'e1');
    const dump = await makeNeiDump(join(b.dir, 'dump'), dumpSpec());
    const uploadId = await upload(b, PACK_UPLOAD_KIND.NEI_STANDALONE, await dumpFiles(dump));
    const done = await b.post(`/api/packs/uploads/${uploadId}/complete`);
    expect(done.status).toBe(200);
    const job = await done.json();
    expect([job.state, job.exportId]).toEqual([EXPORT_JOB_STATE.DONE, 'nei_dump']);

    const dir = join(b.dataDir, 'export', 'nei_dump');
    expect(await readFile(join(dir, NEI_FILES.manifest), 'utf8')).toContain(NEI_DUMP_FORMAT);
    expect((await loadConfig(b.configFile)).activeExportId).toBe('nei_dump');
    expect(b.config.activeExportId).toBe('nei_dump');
    expect(b.resets).toBe(1);
    expect((await b.app.pack()).recipes).toHaveLength(1);   // the planner now runs on the dump
    expect((await (await b.get('/api/packs')).json()).packs[0])
      .toMatchObject({ exportId: 'nei_dump', active: true, standalone: true });

    // the same dump a second time gets a folder of its own, and every upload keeps the files it was sent
    const second = await upload(b, PACK_UPLOAD_KIND.NEI_STANDALONE, await dumpFiles(dump));
    expect((await (await b.post(`/api/packs/uploads/${second}/complete`)).json()).exportId).toBe('nei_dump-1');
    for (const id of [uploadId, second]) {
      expect((await readdir(join(b.dataDir, 'dumps', id, 'files'))).length).toBeGreaterThan(0);
    }
  });

  it('leaves the pack in use alone when the dump does not load', async () => {
    const b = await box();
    await makeActiveExport(b, 'e1');
    const files = { ...(await dumpFiles(await makeNeiDump(join(b.dir, 'dump'), dumpSpec()))), [NEI_FILES.recipes]: Buffer.from('not gzip at all') };
    const r = await b.post(`/api/packs/uploads/${await upload(b, PACK_UPLOAD_KIND.NEI_STANDALONE, files)}/complete`);
    expect(r.status).toBe(400);
    expect((await r.json()).message).toContain('The dump does not load:');
    expect((await loadConfig(b.configFile)).activeExportId).toBe('e1');
    expect((await readdir(join(b.dataDir, 'export'))).filter((name) => name.startsWith('nei_'))).toEqual([]);
  });
});

describe('switching packs', () => {
  it('activates an export that finished, and a dump of its own', async () => {
    const b = await box();
    await makeActiveExport(b, 'e1');
    await makeExport(join(b.dataDir, 'export', 'e0'), { ...exportSpec(), manifest: { exportedAt: '2026-10-01T12:00:00Z' } });
    expect((await b.post('/api/packs/e0/activate')).status).toBe(204);
    expect((await loadConfig(b.configFile)).activeExportId).toBe('e0');
    expect(b.config.activeExportId).toBe('e0');
    expect(b.resets).toBe(1);

    await makeNeiDump(join(b.dataDir, 'export', 'nei_x'), dumpSpec());
    expect((await b.post('/api/packs/nei_x/activate')).status).toBe(204);
    expect((await loadConfig(b.configFile)).activeExportId).toBe('nei_x');
  });

  it('refuses what is not a pack, and an id that is not a folder name', async () => {
    const b = await box();
    await makeActiveExport(b, 'e1');
    expect((await b.post('/api/packs/e1/activate')).status).toBe(204);
    expect(await exists(join(b.dataDir, 'export', 'e1', MARKER_OK))).toBe(true);

    await makeExport(join(b.dataDir, 'export', 'failed'), { ...exportSpec(), marker: 'EXPORT_FAILED' });
    const notPack = await b.post('/api/packs/failed/activate');
    expect([notPack.status, (await notPack.json()).message]).toEqual([409, expect.stringContaining('is not a pack')]);

    const missing = await b.post('/api/packs/nope/activate');
    expect([missing.status, (await missing.json()).error]).toEqual([404, 'not-found']);
    const escaping = await b.post('/api/packs/..%2fe1/activate');
    expect([escaping.status, (await escaping.json()).message]).toEqual([400, expect.stringContaining('not a folder name')]);
    expect((await loadConfig(b.configFile)).activeExportId).toBe('e1');
  });
});
