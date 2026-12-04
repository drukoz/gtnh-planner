// What every route module gets (architecture §7.1): the config, the project database and store, the SSE hub, the
// active pack (loaded once per export), the export jobs, and the services later plans register (assets, world, layout,
// planner hooks).

import { join } from 'node:path';
import { activeExportDir, modProfilesDir, type AppConfig } from './config.ts';
import { openDb, type Db } from './db/db.ts';
import { ExportJobs } from './export/jobs.ts';
import { HttpError } from './http/router.ts';
import { SseHub } from './http/sse.ts';
import { loadPack } from './pack/load.ts';
import { PLANNER_UPDATE, ProjectStore } from './projects/store.ts';
import type { Pack } from '../shared/types/pack.ts';
import type { Plan, PlanContext } from '../shared/types/plan.ts';
import type { Project } from '../shared/types/project.ts';

/**
 * What later plans register. The planner hooks are read on every call, never captured at start (ruling R20):
 * `planContext` (architecture §7.1, set by Plan 4) gives the world a project is planned in, else the planner uses an
 * empty context; `planFinish` (§11.16, set by Plan 5) finishes a plan the cache holds before the plan route sends it,
 * and returns a new plan rather than changing the one it gets.
 */
export interface AppServices {
  planContext?: (project: Project) => Promise<PlanContext>;
  planFinish?: (plan: Plan, project: Project) => Promise<Plan>;
  /**
   * Drops the asset service's cached index, texture dump and NEI icons (set by `assetService` in Plan 3). The export
   * jobs call it when the active export changes, so its textures show without a restart (U1a).
   */
  assetsReset?: () => void;
  [name: string]: unknown;
}

export interface AppContext {
  config: AppConfig;
  db: Db;
  projects: ProjectStore;
  sse: SseHub;
  pack(): Promise<Pack>;
  /** The export jobs of this server, one at a time; a finished one activates its export without a restart (U1a). */
  exportJobs: ExportJobs;
  /**
   * Forgets the loaded pack, so the next `pack()` reads the active export and the mod profiles of `data/mod-profiles/`
   * again (multi-mod phase 2 task N3: the `PUT /api/mod-profiles/:ns` route calls it after it writes a profile). A load
   * already under way is not stopped: whoever awaits it gets the pack it was loading.
   */
  reloadPack(): void;
  /** Plans 3–5 register e.g. services.assets, services.world, services.layout, and the planner hooks. */
  services: AppServices;
}

export interface AppDeps {
  loadPack?: (exportDir: string, profilesDir?: string) => Promise<Pack>;
  /** The clock of project timestamps. */
  now?: () => Date;
}

/**
 * Opens `<dataDir>/planner.sqlite` and wires the store, the hub and the export jobs. Projects stored before the current
 * settings defaults are brought to them first, as recorded 'Planner update' ops (`ProjectStore.migrateSettings`), before
 * anything can read or plan them. `pack()` loads the active export on first use and again only when
 * `config.activeExportId` changes (or `reloadPack()` is called); callers that arrive while it loads share that load, and a
 * load that fails is forgotten so the next call tries again. Every load applies the group's mod profiles of
 * `<dataDir>/mod-profiles/` (pack/profiles.ts). The jobs write that same `config` object when they activate an export
 * (U1a), which is what makes a new export take effect without a restart.
 */
export function createApp(config: AppConfig, deps: AppDeps = {}): AppContext {
  const load = deps.loadPack ?? loadPack;
  const db = openDb(join(config.dataDir, 'planner.sqlite'));
  const projects = new ProjectStore(db, { now: deps.now });
  projects.migrateSettings(PLANNER_UPDATE);
  let loaded: { exportId: string; pack: Promise<Pack> } | null = null;
  const services: AppServices = {};

  function pack(): Promise<Pack> {
    const exportId = config.activeExportId;
    if (!exportId) {
      return Promise.reject(new HttpError(503, 'no-export', 'No recipe export yet — run npm run export'));
    }
    if (loaded?.exportId === exportId) return loaded.pack;
    const entry = { exportId, pack: Promise.resolve().then(() => load(activeExportDir(config), modProfilesDir(config))) };
    loaded = entry;
    entry.pack.catch(() => {
      if (loaded === entry) loaded = null;
    });
    return entry.pack;
  }

  return {
    config,
    db,
    projects,
    sse: new SseHub(),
    pack,
    reloadPack(): void {
      loaded = null;
    },
    // The jobs write this config and data/config.json and then drop the assets the old export fed (U1a), so the pack
    // reloads through `pack()` above and the textures through the service's `assetsReset`.
    exportJobs: new ExportJobs({ config, resetAssets: () => services.assetsReset?.() }),
    services,
  };
}
