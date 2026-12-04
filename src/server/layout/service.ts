// The layout service (Plan 5 Task 12; architecture §6.7, §7, §11.8, §11.15–§11.16; spec §3.5–§3.10): each project's
// line layout, cached by the plan's own cache key (export, scan, base, settings hash, and the hash of what the plan read
// of other projects: add-on 17) plus the placement, which only the layout depends on; and the work of Plan 2's
// `planFinish` hook, which merges that layout into the plan: its power fit, its parts broken down to base materials,
// and its pin-linked build steps. The app's real dependencies read the world service and the planner hook on every
// call, so a service registered later is the one used.

import type { AppContext } from '../app.ts';
import { exportDirFor } from '../config.ts';
import { planForProject } from '../http/routes/projects.ts';
import { worldService } from '../http/routes/world.ts';
import { allMachines } from '../pack/lookup.ts';
import { packCacheKey } from '../pack/profiles.ts';
import { expandBomLines, fromSeedBank, partName, seedBankKeys, type BomMake } from '../planner/bom.ts';
import { bomBuildCost } from '../planner/build-cost.ts';
import type { DiskCache } from '../planner/disk-cache.ts';
import { emptyContext, planCacheKey } from '../planner/plan.ts';
import { planStoreFor } from '../planner/plan-store.ts';
import { linePricing } from '../planner/pricing.ts';
import { partSteps } from '../planner/steps.ts';
import { planningThreadOf, type PartStep, type PartStepsInput } from '../planner/thread.ts';
import { emptyScan, layoutLine, type LayoutDeps } from './layout.ts';
import { isOptional, mergeLayoutIntoPlan, subtractReplaced } from './merge.ts';
import type { StuffKey } from '../../shared/keys.ts';
import type { Layout } from '../../shared/types/layout.ts';
import type { Pack } from '../../shared/types/pack.ts';
import type { BomLine, BuildStep, Plan, PlanContext, PlanStep } from '../../shared/types/plan.ts';
import type { Project } from '../../shared/types/project.ts';
import type { BBox, Voxels, WorldScan } from '../../shared/types/world.ts';

/** Layouts kept, the least recently used dropped first. */
export const LAYOUT_CACHE_SIZE = 16;

/**
 * The whole build of a placed line broken down to base materials (`expandBomLines`, architecture §11 entry 41 (9)): the
 * plan's top-level lines less the casings the layout's hatches replace, then the layout's required parts.
 */
interface Expansion {
  lines: BomLine[]; totals: BomLine[];
  // optional addition: the pooled make plan; a breakdown without one makes nothing
  makes?: BomMake[];
  // optional addition: the swap list of every good the build makes, absent when there is none
  alternatives?: Record<StuffKey, PlanStep['alternatives']>;
}

export interface LayoutServiceDeps {
  pack(): Promise<Pack>;
  /**
   * The project's plan before `planFinish`, the one the plan route serves, asked only when a caller brings no plan (the
   * layout route). `finishPlan`, and the projector through `layoutFor(project, plan)`, lay out the plan their own
   * request was served: a plan reads the other projects' summaries when it is made (add-on 17), so asking again could
   * plan another line after a publish in between.
   */
  plan(project: Project): Promise<Plan>;
  /** Null unless the scan is done. */
  scan(scanId: string): Promise<WorldScan | null>;
  readArea(scanId: string, dim: number, bbox: BBox): Promise<Voxels>;
  /**
   * The whole build of a placed line — the plan's top-level lines, less the replaced casings, then the layout's required
   * parts — broken down with the plan's steps (`expandBomLines`).
   */
  expand(pack: Pack, lines: BomLine[], project: Project,
    // optional addition (architecture §11 entry 41 (9))
    steps?: readonly PlanStep[]): Promise<Expansion>;
  /** Tests inject failures; `layoutLine` by default. */
  layout?: typeof layoutLine;
  // optional addition (plan 12, architecture §11 entry 39)
  /**
   * The raw material to build `lines` (`layoutParts`: the layout's parts other than its hatches) in the project's world
   * context, the plan's `cost.layout`; without it a finished plan gets none.
   */
  layoutCost?(pack: Pack, lines: BomLine[], project: Project): Promise<number>;
  // optional addition (add-on 14 × add-on 17)
  /**
   * The pack a placed line's build steps are worded on, as `planLine` words the plan's own: the line's farm pack
   * (`LinePricing.pack`), whose farm recipes say what its crop farms plant (`partSteps`); without it, or where the line has
   * no farms, the export pack.
   */
  linePack?(pack: Pack, project: Project): Promise<Pack>;
  // optional addition (RUK-563)
  /**
   * A placed line's build steps, `partSteps` on the line's farm pack worked out elsewhere (the app's planning thread);
   * `finishPlan` then asks no `linePack`. Without it, `finishPlan` words them here, on `linePack`'s pack.
   */
  steps?(pack: Pack, project: Project, input: PartStepsInput): Promise<PartStep[]>;
  // optional addition (RUK-563)
  /**
   * Where what finishing `project`'s plans works out is kept between runs (`planStoreFor`'s `finished`), asked when a
   * layout entry is made; without it, or when it gives undefined, the entry keeps it in memory only.
   */
  store?(project: Project): DiskCache | undefined;
}

export interface LayoutService {
  /** The layout of `plan` in `project`, or of the plan `deps.plan` gives when there is none (`plan`: add-on 17). */
  layoutFor(project: Project, plan?: Plan): Promise<Layout>;
  /** The plan with its own layout merged in; a plan with nothing to build comes back as it is (same object). */
  finishPlan(plan: Plan, project: Project): Promise<Plan>;
  /** Layouts computed so far (cache misses). */
  readonly computations: number;
}

/**
 * What finishing a plan with its layout works out: the whole build broken down (what the group takes from its seed bank
 * marked so), the raw material of the layout's parts (null without `layoutCost`), and the build steps worded.
 */
interface Finished { expansion: Expansion; cost: number | null; worded: PartStep[] }

/**
 * A cached layout, by its key; once a plan was finished with it, what that worked out; and where that is kept between
 * runs, decided when the entry is made, before its layout reads the scan.
 */
interface Entry { key: string; layout: Promise<Layout>; finished: Promise<Finished> | null; store: DiskCache | undefined }

/**
 * The layout's parts `cost.layout` prices (plan 12, architecture §11 entry 39): its required (non-optional) parts but its
 * hatches — each new multiblock's build already holds the hatches it needs to run less the casings they stand on (Task
 * 2), and the hatches its exported structure holds are on Plan 2's build list; the layout's own picks of those may
 * differ in tier, which is not counted twice. A taller tower's added casings stay: no build counts them.
 */
export function layoutParts(pack: Pack, layout: Layout): BomLine[] {
  const hatches = new Set(allMachines(pack).filter((m) => m.kind === 'hatch').map((m) => m.itemKey));
  return layout.bom.filter((l) => !isOptional(l) && !(l.group === 'machines' && hatches.has(l.key)));
}

/**
 * The plan cache key of `plan` in `project`'s scan and base (architecture §11.8; its pack element carries the hash of
 * the mod profiles the plan's pack was loaded with, `packCacheKey`, so an edited profile lays the line out again), then
 * `x:<plan.crossHash>` when the
 * plan read other projects' summaries (add-on 17, §11.45 (4): a plan made again because what it read changed, under the
 * same settings hash, is laid out again), then the placement as `<x>,<y>,<z>@<rotation>` ('-' without one).
 */
export function layoutKey(plan: Plan, project: Project): string {
  const { scanId, baseId } = project.world;
  const { placement } = project;
  const read = plan.crossHash === undefined ? '' : `|x:${plan.crossHash}`;
  return `${planCacheKey(plan.settingsHash, packCacheKey(plan.exportId, plan.profilesHash), scanId, baseId)}${read}|${placement ? `${placement.origin.join(',')}@${placement.rotation}` : '-'}`;
}

/**
 * Layouts by `layoutKey`, at most `LAYOUT_CACHE_SIZE`. Callers that ask for a key while it is being laid out share
 * that computation; one that fails is not kept, so the next caller tries again. The same holds for the expansion of a
 * placed line's whole build (the key covers the plan it was finished with), kept next to its layout.
 */
export function createLayoutService(deps: LayoutServiceDeps): LayoutService {
  const layOut = deps.layout ?? layoutLine;
  const entries = new Map<string, Entry>();
  let computations = 0;

  /** The layout of `plan` in `project`'s scan (an empty scan while there is none or it is not done). */
  async function compute(plan: Plan, project: Project): Promise<Layout> {
    const pack = await deps.pack();
    const { scanId } = project.world;
    if (scanId === null) return layOut(pack, plan, emptyScan(), project, {});
    const scan = await deps.scan(scanId);
    const layoutDeps: LayoutDeps = { readArea: (dim, bbox) => deps.readArea(scanId, dim, bbox) };
    return layOut(pack, plan, scan ?? emptyScan(), project, layoutDeps);
  }

  /**
   * The entry of `given`'s key in `project` (of `deps.plan`'s plan when none is given), made the youngest; a miss
   * lays that plan out and drops the oldest beyond the cap. Nothing is awaited between the lookup and the insert, so
   * concurrent callers share one computation.
   */
  async function entryFor(project: Project, given?: Plan): Promise<Entry> {
    const plan = given ?? (await deps.plan(project));
    const key = layoutKey(plan, project);
    const hit = entries.get(key);
    if (hit !== undefined) {
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    }
    computations++;
    const store = deps.store?.(project);
    const entry: Entry = { key, layout: compute(plan, project), finished: null, store };
    entries.set(key, entry);
    if (entries.size > LAYOUT_CACHE_SIZE) entries.delete(entries.keys().next().value as string);
    entry.layout.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    return entry;
  }

  /**
   * `Finished` of `plan` placed as `layout`: the whole build broken down with the plan's steps (architecture §11 entry
   * 41 (9)), then the layout's parts priced (`layoutParts`) and the build steps worded, side by side.
   */
  async function workOut(pack: Pack, layout: Layout, project: Project, plan: Plan): Promise<Finished> {
    const tops = plan.buildList.map(({ key, amount, why, group }): BomLine => ({ key, amount, why, ...(group === undefined ? {} : { group }) }));
    const whole = [...subtractReplaced(tops, layout.replaced ?? []), ...layout.bom.filter((l) => !isOptional(l))];
    const broken = await deps.expand(pack, whole, project, plan.steps);
    const price = deps.layoutCost;
    const cost = price === undefined ? Promise.resolve(null) : price(pack, layoutParts(pack, layout), project);
    // what the group takes from its seed bank is no import, as the plan's breakdown decided it (its `seedBank` lines)
    const bank = seedBankKeys(plan.buildList);
    const expansion: Expansion = { ...broken, lines: fromSeedBank(broken.lines, bank), totals: fromSeedBank(broken.totals, bank) };
    const input: PartStepsInput = { steps: plan.steps, bom: { lines: expansion.lines, totals: expansion.totals, makes: expansion.makes ?? [] }, tier: plan.tier };
    const worded = deps.steps !== undefined
      ? deps.steps(pack, project, input)
      : (async () => partSteps(deps.linePack === undefined ? pack : await deps.linePack(pack, project), input))();
    const [priced, steps] = await Promise.all([cost, worded]);
    return { expansion, cost: priced, worded: steps };
  }

  /**
   * What finishing `plan` with `layout` (its entry's) works out, once per entry: from the entry's store when it holds
   * it, else worked out (`workOut`) and kept there too. One that fails is not kept, so the next finish tries again.
   */
  function finishedOf(entry: Entry, pack: Pack, layout: Layout, project: Project, plan: Plan): Promise<Finished> {
    if (entry.finished !== null) return entry.finished;
    const finished = (async (): Promise<Finished> => {
      const stored = await entry.store?.get(entry.key);
      if (typeof stored === 'object' && stored !== null && 'expansion' in stored && 'worded' in stored) return stored as Finished;
      const made = await workOut(pack, layout, project, plan);
      void entry.store?.put(entry.key, made);
      return made;
    })();
    entry.finished = finished;
    finished.catch(() => {
      if (entry.finished === finished) entry.finished = null;
    });
    return finished;
  }

  return {
    get computations() {
      return computations;
    },
    async layoutFor(project, plan) {
      return (await entryFor(project, plan)).layout;
    },
    async finishPlan(plan, project) {
      if (plan.status !== undefined && plan.status !== 'ok') return plan;
      const entry = await entryFor(project, plan);
      const layout = await entry.layout;
      const pack = await deps.pack();
      const { expansion, cost, worded } = await finishedOf(entry, pack, layout, project, plan);
      const parts = worded.map((s, i): BuildStep => ({ ...s, order: i + 1 }));
      const nameOf = (k: string): string => (k.startsWith('map:') ? pack.maps.get(k.slice(4))?.name ?? k.slice(4) : partName(pack, k));
      return mergeLayoutIntoPlan(plan, layout, { ...expansion, parts }, nameOf, cost === null ? undefined : cost);
    },
  };
}

/**
 * The app's layout service (`app.services.layout`), created on first use: the active pack, the plan the plan route
 * serves (`planForProject`) for a caller that brings none, scans and voxels from the world service, and the whole build
 * broken down (with the plan's steps) and the layout's parts priced in the project's world context
 * (`app.services.planContext`, else an empty one), and the build steps worded on the line's farm pack (`linePack`).
 */
export function layoutService(app: AppContext): LayoutService {
  const existing = app.services.layout as LayoutService | undefined;
  if (existing !== undefined) return existing;
  // The planning work on the app's planning thread when it has one (main.ts starts it), so this thread keeps answering.
  const thread = planningThreadOf(app);
  const contextOf = async (project: Project): Promise<PlanContext> => app.services.planContext?.(project) ?? emptyContext();
  const dirOf = (pack: Pack): string => exportDirFor(app.config, pack.manifest.exportId);
  const service = createLayoutService({
    pack: () => app.pack(),
    plan: (project) => planForProject(app, project),
    scan: (scanId) => worldService(app).getScan(scanId),
    readArea: (scanId, dim, bbox) => worldService(app).readArea(scanId, dim, bbox),
    expand: async (pack, lines, project, steps) => (thread !== undefined
      ? thread.expand(dirOf(pack), lines, project.settings, await contextOf(project), steps)
      : expandBomLines(pack, lines, project.settings, await contextOf(project), steps === undefined ? undefined : { steps })),
    // the layout's parts at the prices the plan's machines are priced at (plan 12: `cost.layout`)
    layoutCost: async (pack, lines, project) => (thread !== undefined
      ? thread.layoutCost(dirOf(pack), project.settings, await contextOf(project), lines)
      : bomBuildCost(pack, project.settings, await contextOf(project), lines)),
    // the line's farm pack from its pricing (memoized: the plan route priced the line), so its build steps say what its
    // crop farms plant as the plan's own do (add-on 17)
    linePack: async (pack, project) => (await linePricing(pack, project.settings, await contextOf(project)))?.pack ?? pack,
    ...(thread === undefined ? {} : {
      steps: async (pack: Pack, project: Project, input: PartStepsInput) =>
        thread.partSteps(dirOf(pack), project.settings, await contextOf(project), input),
    }),
    // what finishing a plan worked out, kept on disk between runs when the app has a store (main.ts opens it)
    store: (project) => planStoreFor(app, project)?.finished,
  });
  app.services.layout = service;
  return service;
}
