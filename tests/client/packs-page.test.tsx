// The Packs page (multi-mod phase 2, T-20): the list of packs with the one in use marked, the three ways to add one and
// the rule that says who may, the upload of a picked folder, and the export job followed to its end. The routes are the
// contract of `src/shared/types/api.ts` (built in U1b), so every call here is answered by a mocked fetch.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../src/client/api/client.ts';
import { followJob, JOB_POLL_MS, JOB_STATE_TEXT, packPickOf, packsApi, uploadPack, type PackUploadItem, type PickedFile } from '../../src/client/state/packs.ts';
import { matchPath } from '../../src/client/router.ts';
import { JobPanel, PackList, PacksPage, UploadChoices, UploadSection, type PickedUpload } from '../../src/client/views/PacksPage.tsx';
import { TOP_PAGES } from '../../src/client/views/top-pages.ts';
import { EXPORT_JOB_STATE, PACK_UPLOAD_KIND, type ExportJobStatus, type PackSummary } from '../../src/shared/types/api.ts';

const NO_UPLOAD = 'Uploading is only allowed from this computer, or once a password is set (npm run set-password).';

function pack(exportId: string, over: Partial<PackSummary> = {}): PackSummary {
  return {
    exportId, active: false, packVersion: 'GTNH 2.7.0', gtVersion: '2.7.0', exportedAt: '2026-10-17T12:00:00.000Z',
    mods: 320, recipes: 120_000, nei: null, standalone: false, ...over,
  };
}

function job(state: ExportJobStatus['state'], over: Partial<ExportJobStatus> = {}): ExportJobStatus {
  return {
    jobId: 'j1', kind: PACK_UPLOAD_KIND.SERVER, state, startedAt: '2026-10-17T12:00:00.000Z',
    log: ['reading mods', 'wrote 120000 recipes'], exportId: null, issues: [], ...over,
  };
}

/** fetch answering each call in order, and recording method, url and body. */
function mockFetch(...answers: Array<{ body: unknown; status?: number }>) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let n = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
    const answer = answers[Math.min(n, answers.length - 1)]!;
    n += 1;
    return new Response(answer.status === 204 ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ---- the page and its route ----

describe('the Packs page and its route', () => {
  it('is the Packs top page, after the world', () => {
    expect(TOP_PAGES.map((p) => p.path)).toEqual(['/projects', '/world', '/packs']);
    expect(TOP_PAGES.at(-1)).toEqual({ path: '/packs', label: 'Packs', component: PacksPage });
    expect(matchPath('/packs')).toEqual({ name: 'top', path: '/packs' });
  });

  it('asks the server for the packs, newest first, and for whether this visitor may upload', async () => {
    const calls = mockFetch({ body: { packs: [pack('e2', { active: true }), pack('e1')], canUpload: true } });
    const answer = await packsApi.list();
    expect(calls).toEqual([{ method: 'GET', url: '/api/packs', body: undefined }]);
    expect(answer.packs.map((p) => p.exportId)).toEqual(['e2', 'e1']);
    expect(answer.canUpload).toBe(true);
  });

  it('keeps the server\'s own words of a refusal, so a 403 is shown as it was written', async () => {
    mockFetch({ body: { error: 'no-password', message: NO_UPLOAD }, status: 403 });
    const err = await packsApi.createUpload(PACK_UPLOAD_KIND.SERVER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).message).toBe(NO_UPLOAD);
  });

  it('names the pack in use, its versions, its counts, its NEI dump and the pack made of a dump alone', () => {
    const html = renderToStaticMarkup(
      <PackList
        packs={[
          pack('e2', { active: true, nei: { dumpId: 'd1', handlers: 1_234, recipes: 56_789 } }),
          pack('e1', { packVersion: 'NEI dump 2.6.1', gtVersion: '2.6.1', standalone: true, mods: 0, recipes: 40_000 }),
        ]}
        error={null}
        activating={null}
        onAsk={() => {}}
        onActivate={() => {}}
        onDismiss={() => {}}
      />,
    );
    const cards = html.split('data-testid="pack-card"').slice(1);
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => /data-active="(\w+)"/.exec(c)?.[1])).toEqual(['true', 'false']);
    expect(cards.map((c) => c.includes('data-testid="pack-active"'))).toEqual([true, false]);
    expect(cards.map((c) => c.includes('>Use this pack</button>'))).toEqual([false, true]);
    for (const t of ['GTNH 2.7.0', 'GregTech 2.7.0', '320 mods', '120,000 recipes', 'NEI: 1,234 handlers, 56,789 recipes']) expect(html).toContain(t);
    expect(html).toContain('NEI only (no world data or 3D structures)');
    expect(html).toContain('NEI dump 2.6.1');
  });

  it('asks before switching the pack, because every project plans against the one in use', () => {
    const html = renderToStaticMarkup(
      <PackList
        packs={[pack('e2', { active: true }), pack('e1')]}
        error={null}
        activating={{ exportId: 'e1', busy: false, error: 'The pack is still being exported' }}
        onAsk={() => {}}
        onActivate={() => {}}
        onDismiss={() => {}}
      />,
    );
    const cards = html.split('data-testid="pack-card"').slice(1);
    expect(cards.map((c) => c.includes('role="alertdialog"'))).toEqual([false, true]);
    expect(cards[1]).toContain('Use the pack GTNH 2.7.0?');
    expect(cards[1]).toContain('>Use this pack</button>');
    expect(cards[1]).toContain('>Keep the current pack</button>');
    expect(cards[1]).toContain('The pack is still being exported');
  });

  it('says what listing the packs costs, and what an empty server holds', () => {
    expect(renderToStaticMarkup(<PackList packs={null} error={null} activating={null} onAsk={() => {}} onActivate={() => {}} onDismiss={() => {}} />))
      .toContain('Loading the packs');
    expect(renderToStaticMarkup(<PackList packs={[]} error={null} activating={null} onAsk={() => {}} onActivate={() => {}} onDismiss={() => {}} />))
      .toContain('No pack on this server yet');
    expect(renderToStaticMarkup(<PackList packs={null} error="The server answered 500" activating={null} onAsk={() => {}} onActivate={() => {}} onDismiss={() => {}} />))
      .toContain('Could not list the packs: The server answered 500');
  });
});

// ---- adding a pack ----

const pickedFile = (path: string, size = 10): PickedFile => ({ path, size, blob: async () => new Blob([new Uint8Array(size)]) });
const picked = (kind: PackUploadKind, label = 'GTNH-2.7.0', extra: PickedFile[] = []): PickedUpload =>
  ({ kind, label, pick: packPickOf([pickedFile(`${label}/mods/gregtech.jar`, 100), ...extra], kind) });

describe('the three ways to add a pack', () => {
  it('offers the server folder, the dump added to the pack in use, and the dump on its own', () => {
    const html = renderToStaticMarkup(
      <UploadChoices picked={null} busy={false} progress={null} error={null} onPick={() => {}} onUpload={() => {}} onStop={() => {}} />,
    );
    const choices = html.split('data-testid="upload-choice"').slice(1);
    expect(choices).toHaveLength(3);
    expect(choices.map((c) => /data-kind="(\d)"/.exec(c)?.[1])).toEqual(['0', '1', '2']);
    expect(choices[0]).toContain('GTNH server folder (2.7 or newer)');
    expect(choices[1]).toContain('NEI dump: add to the active pack');
    expect(choices[2]).toContain('NEI dump: use on its own');
    expect(choices[2]).toContain('when the full export fails on your pack');
    expect(html.match(/<input type="file" webkitdirectory="" multiple=""/g)).toHaveLength(3);
    expect(choices[0]).toContain('<span>Server folder</span>');
    expect(choices[1]).toContain('<span>Dump folder</span>');
    expect(choices[2]).toContain('<span>Dump folder</span>');
    expect(html).not.toContain('>Send the');   // nothing to send until a folder is picked
  });

  it('shows what the pick sends, naming what a server folder leaves out, and the upload button of its own kind', () => {
    const html = renderToStaticMarkup(
      <UploadChoices
        picked={picked(PACK_UPLOAD_KIND.SERVER, 'GTNH-2.7.0', [pickedFile('GTNH-2.7.0/world/level.dat', 40)])}
        busy={false} progress={null} error={null} onPick={() => {}} onUpload={() => {}} onStop={() => {}}
      />,
    );
    expect(html).toContain('GTNH-2.7.0: 1 file, 1 KB');
    expect(html).toContain('Left out 1 file of the worlds, backups, logs and crash reports.');
    expect(html).toContain('<button type="button" class="primary" data-testid="pack-upload-button">Send the server folder</button>');
    const dump = renderToStaticMarkup(
      <UploadChoices picked={picked(PACK_UPLOAD_KIND.NEI_STANDALONE, 'dumps')} busy={false} progress={null} error={null} onPick={() => {}} onUpload={() => {}} onStop={() => {}} />,
    );
    expect(dump).toContain('dumps: 1 file, 1 KB');
    expect(dump).not.toContain('Left out');   // a dump is sent whole
    expect(dump).toContain('>Send the dump</button>');
  });

  it('shows the progress of the upload running, with a way to stop it, and any error the server wrote', () => {
    const progress = { done: 120, total: 4_321, bytesDone: 3 * 1_048_576, bytesTotal: 6 * 1_048_576, current: 'mods/gregtech.jar' };
    const html = renderToStaticMarkup(
      <UploadChoices picked={picked(PACK_UPLOAD_KIND.SERVER)} busy progress={progress} error={null} onPick={() => {}} onUpload={() => {}} onStop={() => {}} />,
    );
    expect(html).toContain('<progress max="6291456" value="3145728" aria-label="Upload progress">');
    expect(html).toContain('120 of 4,321 files, 3.0 MB of 6.0 MB — sending mods/gregtech.jar');
    expect(html).toContain('data-testid="pack-upload-stop"');
    expect(html).toMatch(/<button type="button" class="primary" disabled="" data-testid="pack-upload-button"/);
    const failed = renderToStaticMarkup(
      <UploadChoices picked={picked(PACK_UPLOAD_KIND.SERVER)} busy={false} progress={null} error={`mods/a.jar: ${NO_UPLOAD}`} onPick={() => {}} onUpload={() => {}} onStop={() => {}} />,
    );
    expect(failed).toContain('mods/a.jar: Uploading is only allowed from this computer');
  });

  it('hides the choices and says who may upload, when this visitor may not', () => {
    const html = renderToStaticMarkup(
      <UploadSection canUpload={false} loading={false} picked={null} busy={false} progress={null} error={null} onPick={() => {}} onUpload={() => {}} onStop={() => {}} />,
    );
    expect(html).toContain(`<p class="banner" role="status">${NO_UPLOAD}</p>`);
    expect(html).not.toContain('data-testid="upload-choice"');
    expect(html).not.toContain('data-testid="upload-input-0"');
  });

  it('waits for the server\'s answer before it says any of that, and links the two documents that explain a pack', () => {
    const html = renderToStaticMarkup(<PacksPage />);   // effects do not run, so nothing has been answered yet
    expect(html).toContain('<main class="page packs-page"><h1>Packs</h1>');
    expect(html).toContain('Loading the packs');
    expect(html).not.toContain(NO_UPLOAD);
    expect(html).not.toContain('data-testid="upload-choice"');
    expect(html).toContain('https://github.com/drukoz/gtnh-planner/blob/main/README.md#making-an-nei-dump');
    expect(html).toContain('https://github.com/drukoz/gtnh-planner/blob/main/docs/mod-profiles.md');
  });
});

// ---- the picked folder ----

describe('the picked folder', () => {
  const serverPick = packPickOf([
    pickedFile('GTNH/server.properties'), pickedFile('GTNH/mods/gregtech.jar'), pickedFile('GTNH/config/gtncm.cfg'),
    pickedFile('GTNH/world/level.dat'), pickedFile('GTNH/world/region/r.0.0.mca'), pickedFile('GTNH/world_nether/region/r.0.0.mca'),
    pickedFile('GTNH/world_the_end/region/r.0.0.mca'),
    pickedFile('GTNH/backups/2026-10-17.zip'), pickedFile('GTNH/logs/latest.log'), pickedFile('GTNH/crash-reports/crash-1.txt'),
  ], PACK_UPLOAD_KIND.SERVER);

  it('sends a server folder without its worlds, backups, logs and crash reports', () => {
    expect(serverPick.files.map((f) => f.rel)).toEqual(['server.properties', 'mods/gregtech.jar', 'config/gtncm.cfg']);
    expect(serverPick.skipped).toBe(7);
    expect(serverPick.bytes).toBe(30);
  });

  it('sends a dump folder whole, with its path relative to the picked folder', () => {
    const dump = packPickOf([pickedFile('dumps/nei-recipes.json'), pickedFile('dumps/logs/a.log')], PACK_UPLOAD_KIND.NEI_MERGE);
    expect(dump.files.map((f) => f.rel)).toEqual(['nei-recipes.json', 'logs/a.log']);
    expect(dump.skipped).toBe(0);
  });
});

// ---- the upload and the job it starts ----

function fakePacksApi(jobs: ExportJobStatus[]) {
  const calls: string[] = [];
  let job = 0;
  return {
    calls,
    createUpload: async (kind: PackUploadKind): Promise<string> => {
      calls.push(`create ${kind}`);
      return 'u1';
    },
    putFile: async (uploadId: string, rel: string, body: Blob): Promise<void> => {
      calls.push(`put ${rel} ${body.size}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    complete: async (uploadId: string): Promise<ExportJobStatus> => {
      calls.push('complete');
      return jobs[0]!;
    },
    job: async (): Promise<ExportJobStatus> => jobs[Math.min(job++, jobs.length - 1)]!,
    cancel: async (): Promise<void> => {
      calls.push('cancel');
    },
  };
}

const item = (rel: string, size: number): PackUploadItem => ({ rel, size, blob: async () => new Blob([new Uint8Array(size)]) });

describe('uploadPack', () => {
  it('opens the upload of its kind, sends every file and answers the job its completion started', async () => {
    const api = fakePacksApi([job(EXPORT_JOB_STATE.QUEUED)]);
    const progress: number[] = [];
    const started = await uploadPack(PACK_UPLOAD_KIND.NEI_STANDALONE, [item('nei-recipes.json', 20), item('icons.png', 30)], api, (p) => progress.push(p.done));
    expect(api.calls).toEqual(['create 2', 'put nei-recipes.json 20', 'put icons.png 30', 'complete']);
    expect(started.jobId).toBe('j1');
    expect(progress).toEqual([0, 0, 1, 2]);
  });

  it('names the file that could not be stored, and sends nothing more after it', async () => {
    const api = fakePacksApi([job(EXPORT_JOB_STATE.QUEUED)]);
    api.putFile = async (uploadId: string, rel: string): Promise<void> => {
      api.calls.push(`put ${rel}`);
      if (rel === 'mods/bad.jar') throw new ApiError(403, 'no-password', NO_UPLOAD);
    };
    await expect(uploadPack(PACK_UPLOAD_KIND.SERVER, [item('mods/a.jar', 1), item('mods/bad.jar', 1), item('mods/c.jar', 1)], api, () => {}))
      .rejects.toThrow(`mods/bad.jar: ${NO_UPLOAD}`);
    expect(api.calls).not.toContain('complete');
  });

  it('stops between files when aborted, and never completes the upload', async () => {
    const api = fakePacksApi([job(EXPORT_JOB_STATE.QUEUED)]);
    const ac = new AbortController();
    const done = uploadPack(PACK_UPLOAD_KIND.SERVER, [item('a', 1), item('b', 1), item('c', 1), item('d', 1), item('e', 1), item('f', 1), item('g', 1)], api, () => {}, ac.signal);
    ac.abort();
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.calls.at(-1)).not.toBe('complete');
  });

  it('sends the files to the contract\'s paths, one directory at a time encoded', async () => {
    const calls = mockFetch(
      { body: { uploadId: 'u 1' } },
      { body: {}, status: 204 },
      { body: job(EXPORT_JOB_STATE.QUEUED) },
    );
    await uploadPack(PACK_UPLOAD_KIND.SERVER, [item('config/a b.cfg', 3)], packsApi, () => {});
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/packs/uploads',
      'PUT /api/packs/uploads/u%201/files/config/a%20b.cfg',
      'POST /api/packs/uploads/u%201/complete',
    ]);
    expect(calls[0]!.body).toEqual({ kind: 0 });
  });
});

describe('followJob', () => {
  it('asks every 2 s and tells each state, until the job is done', async () => {
    vi.useFakeTimers();
    const calls = mockFetch(
      { body: job(EXPORT_JOB_STATE.QUEUED) },
      { body: job(EXPORT_JOB_STATE.EXPORTING) },
      { body: job(EXPORT_JOB_STATE.DONE, { exportId: 'e9' }) },
    );
    const states: number[] = [];
    const ended = followJob('j1', packsApi, (s) => states.push(s.state));
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([EXPORT_JOB_STATE.QUEUED]);
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    expect(states).toEqual([EXPORT_JOB_STATE.QUEUED, EXPORT_JOB_STATE.EXPORTING]);
    await vi.advanceTimersByTimeAsync(JOB_POLL_MS);
    expect(await ended).toMatchObject({ state: EXPORT_JOB_STATE.DONE, exportId: 'e9' });
    expect(states).toEqual([0, 3, 6]);
    expect(calls.map((c) => c.url)).toEqual(['/api/packs/jobs/j1', '/api/packs/jobs/j1', '/api/packs/jobs/j1']);
  });

  it('stops asking once the job has failed or been cancelled', async () => {
    vi.useFakeTimers();
    const calls = mockFetch({ body: job(EXPORT_JOB_STATE.CANCELLED) });
    const ended = followJob('j1', packsApi, () => {});
    await vi.advanceTimersByTimeAsync(4 * JOB_POLL_MS);
    expect(await ended).toMatchObject({ state: EXPORT_JOB_STATE.CANCELLED });
    expect(calls).toHaveLength(1);
  });

  it('cancels a running job at the contract\'s path', async () => {
    const calls = mockFetch({ body: {}, status: 204 });
    await packsApi.cancel('j 1');
    expect(calls).toEqual([{ method: 'POST', url: '/api/packs/jobs/j%201/cancel', body: undefined }]);
  });

  it('activates a pack at the contract\'s path', async () => {
    const calls = mockFetch({ body: {}, status: 204 });
    await packsApi.activate('e 1');
    expect(calls).toEqual([{ method: 'POST', url: '/api/packs/e%201/activate', body: undefined }]);
  });
});

describe('the job as the page shows it', () => {
  it('names every state, and offers Cancel only while the job runs', () => {
    for (const state of [0, 1, 2, 3, 4, 5, 6, 7, 8] as const) {
      const html = renderToStaticMarkup(<JobPanel job={job(state)} error={null} onCancel={() => {}} />);
      expect(html).toContain(`<strong>${JOB_STATE_TEXT[state]}</strong>`);
      expect(html).toContain('server folder');
      expect(html.includes('data-testid="job-cancel"')).toBe(state <= EXPORT_JOB_STATE.TEXTURES);
    }
    expect(JOB_STATE_TEXT[EXPORT_JOB_STATE.DONE]).toBe('Done');
    expect(JOB_STATE_TEXT[EXPORT_JOB_STATE.FAILED]).toBe('Failed');
    expect(JOB_STATE_TEXT[EXPORT_JOB_STATE.CANCELLED]).toBe('Cancelled');
  });

  it('shows the log in a box that scrolls, the pack it made, and what it reported with the errors first', () => {
    const html = renderToStaticMarkup(
      <JobPanel
        job={job(EXPORT_JOB_STATE.FAILED, {
          log: ['reading mods', 'no recipe export for Extra Utilities'],
          issues: [
            { level: 'warn', code: 'no-texture', text: '2 items have no icon' },
            { level: 'error', code: 'bad-dump', text: 'nei-recipes.json is not a dump' },
          ],
        })}
        error={null}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('<ul class="search-results"');
    expect(html).toContain('<li>reading mods</li>');
    expect(html).toContain('no recipe export for Extra Utilities');
    const issues = html.split('data-testid="job-issues"')[1]!;
    expect(issues.indexOf('bad-dump')).toBeLessThan(issues.indexOf('no-texture'));
    expect(issues).toContain('<li class="error">bad-dump: nei-recipes.json is not a dump</li>');
    expect(issues).toContain('<li class="muted">no-texture: 2 items have no icon</li>');
    expect(html).not.toContain('is ready');
    const done = renderToStaticMarkup(<JobPanel job={job(EXPORT_JOB_STATE.DONE, { exportId: 'e9' })} error={null} onCancel={() => {}} />);
    expect(done).toContain('The pack e9 is ready.');
  });

  it('says how following the job failed, and shows nothing before there is a job', () => {
    expect(renderToStaticMarkup(<JobPanel job={null} error="Could not follow the export: offline" onCancel={() => {}} />))
      .toContain('Could not follow the export: offline');
    expect(renderToStaticMarkup(<JobPanel job={null} error={null} onCancel={() => {}} />)).toBe('');
  });
});
