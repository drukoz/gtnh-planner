// Request and response bodies of the HTTP API (architecture §7, §8, §11.6). Plans 3–5 append their own; nothing here is
// renamed or reshaped. Pure TypeScript shared by server and browser: nothing from node:* may be imported here.

import type { StuffKey } from '../keys.ts';
import type { BlockRef, Capability, DimensionInfo, ModProfile, PackManifest, RecipeSource } from './pack.ts';
import type { PlanObjective, PlanSettings } from './plan.ts';
import type { ProjectOp } from './project.ts';

/** Who is acting; the value is `encodeURIComponent(name)` and the server decodes it. */
export const NAME_HEADER = 'X-Planner-Name';

/** The body of every error response. */
export interface ApiError { error: string; message: string }

/** `GET /api/pack`: §7's fields plus the settings panel's checklists (§11.6). */
export interface PackInfo {
  manifest: PackManifest; mapCount: number; recipeCount: number; itemCount: number /* the item table's, without crop items */;
  dimensions: DimensionInfo[]; capabilities: Capability[]; exclusionRules: string[];
  // optional addition
  /** The material names an avoid entry can be, with their display names, sorted by display name (§11.25). */
  materials?: Array<{ name: string; label: string }>;
  // optional addition
  /**
   * The machines the "Machines we have" list can name (plan 09 ruling P21): those a plan can put on a step (a singleblock
   * or a multiblock running a recipe map), sorted by name, then tier, then mteId. `tier` is absent for a multiblock,
   * which has none of its own (it runs at its energy hatch's).
   */
  machines?: Array<{ mteId: number; name: string; tier?: number }>;
}

// optional additions (multi-mod phase 2, the mod profiles, task N3)
/**
 * `GET /api/mod-profiles`: every profile file of the group's `data/mod-profiles/` that read well, by ns, and what reading
 * the folder warned — a file it skipped whole, a key the format has no place for, an entry of a name this pack does not
 * have. The warnings of the pack that is loaded now are the pack route's (`/api/pack`).
 */
export interface ModProfilesInfo { profiles: ModProfile[]; warnings: string[] }
/** `PUT /api/mod-profiles/:ns`: the profile as it was written, and what checking it warned. */
export interface ModProfileSaved { ns: string; profile: ModProfile; warnings: string[] }

/** One recipe as the item browser shows it; an ingredient with alternatives shows its first option. */
export interface RecipeSummary {
  id: string; source: RecipeSource; maps: string[]; machineName: string; tier: number; euPerTick: number; durationTicks: number;
  inputs: Array<{
    key: StuffKey; name: string; amount: number; consumed: boolean;
    // optional addition (plan 09 controller rulings): every option of an ore-dictionary slot, the first one included
    options?: Array<{ key: StuffKey; name: string; amount: number }>;
  }>;
  outputs: Array<{ key: StuffKey; name: string; amount: number; chance: number }>;
  /** From `flags.fake`: display only, the machine runs its own code. */
  fake?: boolean;
}

/** `GET /api/pack/stuff/:key`: at most 50 producers and 50 consumers. */
export interface StuffInfo { key: StuffKey; name: string; producers: RecipeSummary[]; consumers: RecipeSummary[] }

/** `GET /api/projects`, newest first. */
export interface ProjectListEntry { id: string; name: string; rev: number; target: StuffKey | null; updatedAt: string }

export interface CreateProjectBody { name: string; settings?: Partial<PlanSettings> }
export interface OpsBody { ops: ProjectOp[] }
export interface OpsResult { rev: number }

/** SSE `op` (§8). */
export interface OpEvent { rev: number; op: ProjectOp; by: string; at: string }
/** SSE `plan` (§8): the plan and the layout of this revision may have changed. */
export interface PlanEvent { rev: number }

// Plan 4: the /api/world bodies live in world-api.ts (ruling R2).
export type { WorldSourcesResponse, StartScanRequest, StartScanResponse, WorldScanListItem, CreateUploadResponse, PaletteName } from './world-api.ts';

// --- assets (Plan 3; architecture §6.5, §11.17) ---

/** `POST /api/assets/icons` → `IconDescriptor[]` in request order; at most `ASSET_KEYS_MAX` keys. */
export interface AssetIconsRequest { keys: StuffKey[] }
/**
 * `POST /api/assets/blocks` → `BlockFaces[]` in request order; at most `ASSET_BLOCKS_MAX` blocks. `facing`
 * (ForgeDirection 0..5, default 2 = north) applies to every block, so each facing is its own request.
 */
export interface AssetBlocksRequest { blocks: BlockRef[]; facing?: number }
/** `POST /api/assets/covers` → `CoverLayers[]` in request order; at most `ASSET_KEYS_MAX` items. */
export interface AssetCoversRequest { items: StuffKey[] }
export const ASSET_KEYS_MAX = 500;
export const ASSET_BLOCKS_MAX = 500;

/** `GET /api/projects?deleted=1` (§11.24), newest deletion first: restorable until purged 7 days after `deletedAt`. */
export interface DeletedProjectSummary { id: string; name: string; rev: number; target: StuffKey | null; updatedAt: string; deletedAt: string; deletedBy: string }
/** SSE `deleted` (§11.24): the last event of every stream of a project someone deleted; the stream then ends. */
export interface DeletedEvent { id: string; by: string; at: string }

// --- pack names (Plan 16; architecture §11.43(f)) ---

/**
 * `POST /api/pack/names` → `Array<string | null>` in request order: the pack's name of each item or fluid, null for a
 * key the pack does not hold; at most `ASSET_KEYS_MAX` keys of at most 300 characters each.
 */
export interface PackNamesRequest { keys: StuffKey[] }

// --- planning modes (add-on 17; architecture §11.45 (5)) ---

/**
 * One planning mode of a project's compare: `ok` with its plan's summary, `failed` with why, or `pending` (still planning
 * when the answer went out; SSE `compare` says when it is done). `avoids`: raw goods another mode's plan buys and this one
 * does not; `adds`: raw goods only this one buys; both sorted.
 */
export interface CompareMode {
  objective: PlanObjective; status: 'ok' | 'failed' | 'pending'; error?: string;
  summary?: { rawPerHour: number; rawBuild: number; newMachines: number; rawSources: number; steps: number; peakEUt: number };
  avoids?: StuffKey[]; adds?: StuffKey[];
  credited?: StuffKey[] /* byproducts of its own line's runs credited to projects that need them, sorted; absent when none */;
}
/** `GET /api/projects/:id/compare`: the three modes in `PLAN_OBJECTIVES` order, and the one the project plans for. */
export interface CompareResult { rev: number; current: PlanObjective; modes: CompareMode[] }
/** SSE `compare` (§8): the modes still planning in this revision's compare are done; fetch it again. */
export interface CompareEvent { rev: number }

// --- packs: what the server holds and how a pack is uploaded (multi-mod phase 2, the NEI recipes; architecture §7, §11.56) ---

/** Export job states: 0 queued, 1 uploading, 2 cloning, 3 exporting, 4 checking, 5 extracting textures, 6 done, 7 failed, 8 cancelled. */
export const EXPORT_JOB_STATE = { QUEUED: 0, UPLOADING: 1, CLONING: 2, EXPORTING: 3, CHECKING: 4, TEXTURES: 5, DONE: 6, FAILED: 7, CANCELLED: 8 } as const;
export type ExportJobState = (typeof EXPORT_JOB_STATE)[keyof typeof EXPORT_JOB_STATE];
/** What an upload holds: 0 a GTNH server folder (exported, then activated), 1 an NEI dump merged into the active export, 2 an NEI dump as a pack of its own. */
export const PACK_UPLOAD_KIND = { SERVER: 0, NEI_MERGE: 1, NEI_STANDALONE: 2 } as const;
export type PackUploadKind = (typeof PACK_UPLOAD_KIND)[keyof typeof PACK_UPLOAD_KIND];
/**
 * One pack the server holds: its export, whether the planner runs on it (`active`), and what an NEI dump adds to it
 * (`nei`, null when it has none). `standalone` is a pack that is an NEI dump of its own, made from no server folder.
 */
export interface PackSummary { exportId: string; active: boolean; packVersion: string; gtVersion: string; exportedAt: string; mods: number; recipes: number; nei: { dumpId: string; handlers: number; recipes: number } | null; standalone: boolean }
/** Every pack the server holds, newest first, and whether this visitor may upload one. */
export interface PacksResponse { packs: PackSummary[]; canUpload: boolean }
/** What an upload will hold; the body that starts an upload. */
export interface CreatePackUploadRequest { kind: PackUploadKind }
/** The id the upload's bytes are sent against, and the job that works them into a pack. */
export interface CreatePackUploadResponse { uploadId: string }
/**
 * One export job as it runs: its state, the lines it logged (`log`, oldest first, at most the last 200), the pack it
 * made (`exportId`, null until it is done), and what the export or dump reported (`issues`).
 */
export interface ExportJobStatus { jobId: string; kind: PackUploadKind; state: ExportJobState; startedAt: string; log: string[] /* last 200 lines */; exportId: string | null; issues: Array<{ level: 'error' | 'warn'; code: string; text: string }> }
