// The build-cost MIP (plan 12 Task 4; spec §3.3 Objective and "Reusing machines we have", architecture §11.39): inside
// `solveLine`, when build cost counts, it weighs the raw material a line consumes over the build horizon (Make N: the
// batch) against the raw material to build the machines it adds beyond those the group owns — whole new machines per
// sharing pool (with `BuildModel.share`, the steps of one machine option and sharing key share them; else every step has
// its own), all of one option per step, owned machines of every eligible option beside them at no build (an owned machine
// serves one sharing key), Make N's one added machine per type, the cleanroom as one more machine, and plan 09's step
// charge measured against the raw material with gathered world blocks dug, never below the charge on one raw unit (or
// against the leanest line's raw material where that is more than LEAN_BASE_ABOVE times it: fix wave 3 (B2)), paid per
// machine block (fix wave 2 (a): each new machine of a step or a sharing pool, an Auto Workbench included, once; an
// owned one OWNED_STEP_SHARE of it in a running line, ledger 265; a step by hand or on another pseudo machine once, a
// crafting-table one HAND_STEP_WEIGHT times), within the raw cap where one is given (fix wave 3 (A), `rawBound`). Its
// decision (`decode`, or `roundUp` of the LP relaxation or of S1 when the far time guard stops it) keeps the later stages
// within the machines it bought (`laterRoom`). The plan fix wave (controller ruling 183 (2)) made its node and
// simplex-iteration limits the one thing that decides it — no plan depends on time or load — and its model strong and
// small enough that it plans real lines within plan 09's 5 s (fix wave 3 (F): 50 nodes without strong branching, a retry
// at 1e-9 when its root LP fails, the cheapest incumbent by `exactCost`: solve.ts `pickBuild`): valid rows that bring the
// fixed costs of the steps a line cannot do without into
// the relaxation, a step whose machines one binary prices where that is exact up to one machine, no columns for options
// another builds for less, and a start from plan 09's sparse plan (`solveLine`).

import { isFluidKey, type StuffKey } from '../../shared/keys.ts';
import type { LpRecipe } from './candidates.ts';
import type { LpModel, LpRow } from './lp.ts';
import { poolKey, type BuildModel, type MachineOption } from './machine-options.ts';
import { compareMachineId, type MachineId } from '../../shared/ids.ts';
import { sig9 } from './round.ts';
import { STEP_BIG_M, type MainLp } from './solve.ts';

/**
 * The build MIP's node limit (fix wave 3 (F), ledger 248; strong branching off, so BUILD_MIP_MAX_LP_ITERATIONS bounds
 * every node): deterministic, like plan 09's STEP_MIP_MAX_NODES. The root alone (the fix wave's 1, controller ruling 183
 * (2)) left Good Electronic Circuit 2/min HV `feasible` at bound 17.12 against 17.41 where one more node proves it; 50
 * prove it at 33,968 iterations (37 nodes). On 66 lines of the 2.9 export (a5f5100's 48-plan corpus, the 8 calibration
 * plans, the reference R0, R1, V1 and V4, GEC 2/min HV default and on AE2, 4 live projects) it plans none worse by
 * `exactCost` than the root alone, 48 of them proven optimal against 44, for 7 s more MIP time in all (+13 %, loaded
 * host); 3 or 10 nodes with strong branching took 35-62 s on AE2 (its iterations escape the cap).
 */
export const BUILD_MIP_MAX_NODES = 50;
/**
 * The tolerance a build MIP whose root LP relaxation did not solve at MIP_FEASIBILITY_TOLERANCE (lp.ts
 * `stopOnRootLpFailure`) runs again at (fix wave 3 (F)): Good Electronic Circuit 2/min HV on AE2 (10,001 rows, 5,321
 * integers) has no bound at 1e-10, its incumbent a lottery of LP-free heuristics (21.41 at seed 0, 15.45-25.39 at seeds
 * 1-4), and at 1e-9 a bound of 13.15 and 15.95 (seeds 1-4: 15.45-15.55).
 */
export const BUILD_MIP_RETRY_TOLERANCE = 1e-9;
/**
 * The build MIP also stops once its simplex iterations reach this (deterministic, `LpModel.maxIterations`), so a root
 * node far larger than the real lines' — at most 32,000 iterations on 26 of them, 0.05–4 s — ends with the best plan it
 * has, the same one whatever the load, long before the time guard would throw it away. A lower bound cut roots short
 * mid-heuristics and left plans up to 28 % dearer by the MIP's objective (the user's line at HV and 0 % at 20,000).
 */
export const BUILD_MIP_MAX_LP_ITERATIONS = 50_000;
/**
 * A far safety net only, never what decides a plan (the node limit does): a MIP it stops is thrown away for the
 * relaxation rounded up, with the `build-cost-approx` warning. The real lines' root nodes take a tenth of it.
 */
export const BUILD_MIP_TIME_LIMIT_SECONDS = 30;

/**
 * Values up to this count as zero: runs per unit of demand (`MainLp`'s unit), and so runs per second up to this times
 * the demand scale (per unit of target, as every threshold of the solver is).
 */
const TINY = 1e-9;
/** A machine count this little above a whole number stays whole (machines.ts: an exact 2 stays 2). */
const WHOLE = 1e-9;
/** The slack of a derived purchase's big-M (S3_TOLERANCE in solve.ts). */
const BIG_M_SLACK = 1e-6;

export interface StepMachines {
  /** The option the step's new machines are of; with none new, the owned option giving it the most capacity. */
  option: MachineOption;
  added: number /* new machines of `option` for this step alone (Make N: 1 on an added type); 0 with `model.share`, where its pool holds them */;
  /** Machines' worth of new capacity of `option` it uses: `added` without `model.share`, its share of the pool's new machines with it. */
  newLoad: number;
  /** With `model.share`: the sharing pool (`poolKey(option, sharingKey)`) its machines belong to. */
  pool?: string;
  ownedLoad: number /* owned machines of `option` it may use: whole machines in direct mode, a share when shared */;
  /** Owned machines of the step's other options it also runs on (rate mode), largest capacity first; absent when none. */
  others?: Array<{ option: MachineOption; ownedLoad: number }>;
}
export interface BuildDecision {
  support: Set<number> /* main recipe columns kept */; machines: Map<string, StepMachines>; cleanroom: boolean;
  /** With `model.share` (empty without): per sharing pool its option, its new machines and the kept steps on it, sorted. */
  pools: Map<string, { option: MachineOption; added: number; steps: string[] }>;
  /**
   * `roundUp` only: the kept steps left with runs no machine covers — steps that can only use owned machines, whose
   * type's owned machines other such steps took (`solveLine` ends the line with `owned-only` warnings; with build cost
   * ignored, only where plan 09's stages on whole owned machines, `ownedOnlyMip`, leave one short too: 12 x 17 F-A);
   * absent when none.
   */
  short?: string[];
  /**
   * Per step of `machines`, the runs a second its machines do, unrounded: the bound `laterRoom` keeps for a step on the
   * machines of several holders. Their shares are rounded to 9 digits, and a bound a hair off the decision's runs made the
   * base stage buy the rest of a good (below) or run a step up to it and sell the surplus back as a purchase of −1e-8
   * inside HiGHS's tolerance (above).
   */
  capacity?: Map<string, number>;
  /** Per step of `machines` (rate mode), the holders of machines it runs on and how much of each, unrounded (`laterRoom`). */
  uses?: Map<string, HolderUse[]>;
  // optional addition (add-on 17, architecture §11.45 (3))
  /**
   * Best multi-output (`BuildMipInput.sources`): the purchase columns whose source binary `s_j` the MIP set to 0, which
   * the later stages keep out (solve.ts: they minimize raw material again and would buy a dropped source back). Set by
   * `decode` of a model with source binaries; absent from the fallback's decision (`roundUp`, `rounded`).
   */
  dropped?: Set<number>;
}
/**
 * Machines a kept step runs on, of one holder (`BuildDecision.uses`): with `model.share` a sharing pool (its new machines
 * and the owned ones it holds), else the step's own machines of one option; `holder` is its pool key (`poolOf`), `fresh`
 * and `owned` the machines' worth of its new and owned machines the step uses (without sharing whole machines, `fresh`
 * the step's new count).
 */
export interface HolderUse { holder: string; option: MachineOption; fresh: number; owned: number }
export interface BuildMipInput {
  lp: MainLp; x1: readonly number[]; s1: number;
  /** The least raw material per unit of demand with gathered world blocks dug (`solveLine`, below); `s1` on a graph without `alsoMade` goods. */
  s1g: number;
  /** Per main column, R3's relative cost: rawCost / s1 + tie-breaks + canonical rank (unused when s1 ≤ 1e-9). */
  columnCost: readonly number[];
  /** R3's bought derived leaves with a price: their purchase column and weight (the big-M is the build MIP's own, below). */
  derived: ReadonlyArray<{ j: number; weight: number }>;
  demandScale: number /* D: actual demand = unit demand × D */; model: BuildModel; stepCharge: number; handWeight: number;
  // optional addition (plan 12, controller ruling 214)
  /** The weight of a crafting-table step no Auto Workbench runs (`LpRecipe.byHand`; `SolveOptions.byHandWeight`); absent: 1. */
  byHandWeight?: number;
  // optional addition (add-on 17)
  /**
   * Per crop farm recipe column `j` (rate mode), `perRun`: the raw material to plant the crop sticks one run a second of
   * it needs (`BuildModel.planting`: `cycleTicks / 20 × (Crop Sticks + its soil)`, the sticks a farm needs being runs a
   * second × seconds a run), weighed as `perRun × D × x_j / σ`, a build cost of its runs. Make N passes none.
   */
  plantings?: ReadonlyArray<{ j: number; perRun: number }>;
  // optional additions (add-on 17, architecture §11.45 (3); rulings R14, S10)
  /**
   * Best multi-output: the purchase columns of the raw goods the line may buy (cost above 0, upkeep aside), each with a
   * binary `s_j` of cost `weight` (objective.ts `sourceWeight`), `x_j − M_j·s_j ≤ 0`, `M_j = obj(start) / c_j × (1 + 1e-6)
   * + TINY` of the start the MIP uses (`c_j` the column's objective coefficient; every objective term is ≥ 0, so a plan no
   * dearer than the start buys no more of it), `s_j = 1` in a start where it buys.
   */
  sources?: { columns: readonly number[]; weight: number };
  /**
   * A whole solution of the same model without the source binaries (the cheapest pre-solve's, solve.ts), which `buildMip`
   * extends with `s_j = 1` where it buys and starts from instead of `roundUp(input, x1)` when it is better in the model's
   * objective or that rounding is no plan (it leaves a step short or, on an AE2 line, makes an item good two ways: add-on
   * 12 x 17 F6).
   */
  start?: readonly number[];
  // optional additions (fix wave 3 (A), (B2))
  /**
   * The leanest line's raw material per unit of demand: what the build stage's plan at step charge 0 (`solveLine`, what
   * "Least raw material" plans) uses, else S1. Over the horizon it is the step charge's base where it is more than
   * LEAN_BASE_ABOVE × σ (`scaleOf`); absent: σ alone.
   */
  leanRaw?: number;
  /** The raw cap: the most raw material per unit of demand (Σ rawCost·x) the plan may use (`layoutOf`); absent: none. */
  rawBound?: number;
  // optional additions (add-on 12 x 17 integration: F3b, U2)
  /**
   * The charge in σ on one block a pseudo step pays (by hand, or on another pseudo machine) in place of `perBlock`: the
   * leanest line's MIP, at step charge 0, keeps the project's charge on them (solve.ts `leanestLine`); absent: `perBlock`.
   */
  pseudoCharge?: number;
  /**
   * The least charge in σ on one block a crafting-table pseudo step pays (`SolveOptions.byHandFloor`: crafting automated
   * at step charge 0, the user's "crafting always automated"); absent: 0.
   */
  byHandFloor?: number;
  // optional addition (release gate round 2, G1: the build stage's lite start)
  /**
   * The lite relaxation (rate mode without sharing; ignored elsewhere): every step with machine options priced as a light
   * step (`Light`) — its first new block on a binary, more runs at the least build per run a second of its options — and
   * its owned machines whole per step, within each type's count, at OWNED_STEP_SHARE of a block's charge each, a binary
   * for its first new block beside them. Each step's machines cost the MIP at least that (a new machine of any option is
   * at least the least block and at least its runs at the least build per run; the owned ones are the MIP's own columns),
   * and the lite has no machine pools or caps, so its optimum is never above the MIP's and any of its plans is a plan of
   * the MIP's rows over the runs. It has a few columns a step where the MIP has several an option, and solve.ts solves it
   * for a start (`liteLine`): on Duty plate its plan rounded up is within 0.003 % of the leanest line's answer.
   */
  lite?: boolean;
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** How many step charges a crafting-table step weighs: `hand` (`SolveOptions.handWeight`), `byHand` for one no bench runs. */
export interface StepWeights { hand: number; byHand: number }

/**
 * A step recipe's weight in the step charge: for a crafting-table recipe `weights.hand`, or `weights.byHand` for one no
 * Auto Workbench of the line runs (`LpRecipe.byHand`, controller ruling 214); 1 for any other. The build MIP's pseudo
 * steps and plan 09's charge MIP (solve.ts) both read it.
 */
export function stepWeight(r: LpRecipe, weights: StepWeights): number {
  if (r.mapId !== 'crafting') return 1;
  return r.byHand !== undefined ? weights.byHand : weights.hand;
}

/**
 * Add-on 12 x 17 F6: on an AE2 line (`BuildModel.share`) at most one step makes each item good as its main output, as an
 * AE2 job crafts an item through the first pattern that makes it (layout/feeding/sim/ae2.ts). The good step column `r`
 * makes as one of those makers: its `main` where that is an item; undefined for a conversion, a fluid or a farm (a farm is
 * no pattern: what it sends the line comes in as a raw input, architecture §11.45 (7); 12 x 17 ruling R7). The one-maker
 * rows (`layoutOf`), `buildMip`'s check of S1 rounded up and solve.ts's `oneMakerEach` all read it.
 */
export function oneMakerGood(r: LpRecipe): StuffKey | undefined {
  return r.kind === 'recipe' && r.farm !== true && r.main !== undefined && !isFluidKey(r.main) ? r.main : undefined;
}

/**
 * Add-on 12 x 17 F6: whether the runs `x` (main columns first) make an item good on two steps (`oneMakerGood`) that each
 * run at all: a start of them sets both steps' binaries (`startOf`), which breaks the one-maker rows of an AE2 line.
 */
function twoMakers(lp: MainLp, x: readonly number[]): boolean {
  const seen = new Set<StuffKey>();
  for (let j = 0; j < lp.recipes.length; j++) {
    const g = oneMakerGood(lp.recipes[j] as LpRecipe);
    if (g === undefined || !((x[j] ?? 0) > 0)) continue;
    if (seen.has(g)) return true;
    seen.add(g);
  }
  return false;
}

/** Whole machines for `load` machines' worth: none for none, else at least one (a running step needs a machine). */
function machinesFor(load: number): number {
  return load > 0 ? Math.max(1, Math.ceil(load - WHOLE)) : 0;
}

/** Whether new machines of `o` may be planned (and weighed). */
function adds(o: MachineOption): boolean {
  return o.canAdd && Number.isFinite(o.solveBuild);
}

/**
 * Fix wave 3 (B2): the step charge is measured against the leanest line's raw material over the horizon only where that
 * is more than this many times σ — a line whose least raw material needs machines nobody would build (the user's poly
 * line: 135 times S1g's). Where the leanest line stays near S1 (Good Electronic Circuit 2/min HV 1.03 times, the user's MV
 * circuit 1.05) σ already measures the plan, and the build MIP stays the one it was before the cap: re-based there, the
 * 2.6 % larger charge cost Good Electronic Circuit 2/min HV its optimality proof within 50 nodes (fix wave 3 review).
 */
export const LEAN_BASE_ABOVE = 2;

/**
 * The share of a new machine block's step charge a block the group owns pays in a running line (the user's ruling of
 * 2026-10-23, ledger 265, controller OQ24): a step on an owned machine still counts toward "Fewest machines" — pipes,
 * power, space — at a smaller weight than a new one, and costs no build. Whole machines per holder: per step and option
 * without sharing, per sharing pool with it (an owned machine two steps share pays once). Make N pays none.
 */
export const OWNED_STEP_SHARE = 0.5;

/**
 * The build MIP's scale (`buildMip`): F = D × horizon (rate) or D (Make N), σ = max(s1g × F, 1) — the raw material one
 * unit of the objective stands for — k = s1 × F / σ (0 when s1 ≤ 1e-9), and `charge`, the step charge on one new machine
 * block in raw material, `stepCharge × σ` (fix wave 2 (a): the charge is paid per new machine block, not per step), or
 * `stepCharge × leanRaw × F` where that base is more than LEAN_BASE_ABOVE × σ (fix wave 3 (B2): a line whose least raw
 * material needs machines nobody would build — the user's poly line, S1g × F = 0.63 raw a day against builds of 17 to
 * 1,441 — still weighs a machine block at a share of what it really runs on). `perBlock` is `charge` in units of σ, the
 * objective's: exactly `stepCharge` where the charge is not re-based. A block the group owns pays OWNED_STEP_SHARE of
 * it in rate mode (`layoutOf`).
 */
export interface Scale { F: number; sigma: number; k: number; charge: number; perBlock: number }

/** The MIP's scale of `input` (`Scale`); solve.ts weighs best multi-output's raw sources in its units (`sourceWeight`). */
export function scaleOf(input: BuildMipInput): Scale {
  const D = input.demandScale;
  const F = input.model.mode === 'rate' ? D * (input.model.horizonSeconds ?? 0) : D;
  const sigma = Math.max(input.s1g * F, 1);
  const lean = (input.leanRaw ?? 0) * F;
  const base = lean > LEAN_BASE_ABOVE * sigma ? lean : sigma;
  const perBlock = base === sigma ? input.stepCharge : (input.stepCharge * base) / sigma;
  return { F, sigma, k: input.s1 > TINY ? (input.s1 * F) / sigma : 0, charge: input.stepCharge * base, perBlock };
}

/** What one new machine of `o` costs the MIP, in raw material: its build and the step charge on one machine block. */
function blockCost(o: MachineOption, charge: number): number {
  return o.solveBuild + charge;
}

/** One option of a step that can run it (`perMachine` above 0), its index in `model.options(id)` and its pool. */
interface Usable { o: MachineOption; index: number; pool: string }
/** A step recipe of the main LP (`kind: 'recipe'`) with its options and sharing key. */
interface Step { j: number; r: LpRecipe; options: readonly MachineOption[]; key: string; usable: Usable[] }

/** The pool of a step on `o`: `poolKey(o, key)` with `model.share`, else one of its own (the option named by its id, as `poolKey` names it). */
function poolOf(model: BuildModel, id: string, key: string, o: MachineOption): string {
  return model.share ? poolKey(o, key) : `${id}#${o.id}:${o.tier}`;
}

/** The step recipes of `input.lp`, in column (id) order. */
function stepsOf(input: BuildMipInput): Step[] {
  const { lp, model } = input;
  const steps: Step[] = [];
  lp.recipes.forEach((r, j) => {
    if (r.kind !== 'recipe') return;
    const options = model.options(r.id);
    const key = model.sharingKey(r.id);
    const usable: Usable[] = [];
    options.forEach((o, index) => {
      if (o.perMachine > 0 && Number.isFinite(o.perMachine)) usable.push({ o, index, pool: poolOf(model, r.id, key, o) });
    });
    steps.push({ j, r, options, key, usable });
  });
  return steps;
}

/** The owned machines of `o`'s type (`model.owned`, else the option's own count). */
function ownedOf(model: BuildModel, o: MachineOption): number {
  return model.owned.get(o.id) ?? o.owned;
}

/** Owned options in the order their machines are used: the most runs a second first, then the lower id. */
function byCapacity(a: Usable, b: Usable): number {
  return b.o.perMachine - a.o.perMachine || compareMachineId(a.o.id, b.o.id);
}

/** The higher tier, then the lower id, first. */
function byTierDown(a: MachineOption, b: MachineOption): number {
  return b.tier - a.tier || compareMachineId(a.id, b.id);
}

/** Make N's pick among options: the lowest build, then the most runs a second, then the lowest id. */
function byBuildUp(a: MachineOption, b: MachineOption): number {
  return a.solveBuild - b.solveBuild || b.perMachine - a.perMachine || compareMachineId(a.id, b.id);
}

/** Make N's owned pick: the highest tier, then the lowest mteId. */
function ownedPick(options: readonly MachineOption[]): MachineOption | undefined {
  return options.filter((o) => o.owned > 0).sort(byTierDown)[0];
}

/** The rate-mode entry of one step: its option, its new load (machines' worth), its owned use per option. */
interface StepUse { step: Step; option: MachineOption; fresh: number /* new machines' worth of `option` */; owned: Map<Usable, number> }

/**
 * The rate-mode `StepMachines` of a step, from its owned use per option and its new load of `option` (`added` is the
 * step's own count, without `model.share`), the runs a second they do, unrounded (`BuildDecision.capacity`), and the
 * holders they belong to (`BuildDecision.uses`: `option`'s first, then the others in `others`' order).
 */
function stepMachines(model: BuildModel, use: StepUse, added: number): { m: StepMachines; capacity: number; uses: HolderUse[] } {
  const { step, option } = use;
  const share = model.share;
  const value = (v: number): number => (share ? sig9(v) : Math.round(v));
  let ownedLoad = 0;
  let capacity = option.perMachine * (share ? use.fresh : added);
  const main: HolderUse = { holder: poolOf(model, step.r.id, step.key, option), option, fresh: share ? use.fresh : added, owned: 0 };
  const others: Array<{ option: MachineOption; ownedLoad: number; capacity: number; use: HolderUse }> = [];
  for (const [u, v] of use.owned) {
    if (!(v > 0)) continue;
    capacity += u.o.perMachine * v;
    if (u.o === option) {
      ownedLoad = value(v);
      main.owned += v;
    } else {
      others.push({ option: u.o, ownedLoad: value(v), capacity: u.o.perMachine * v, use: { holder: u.pool, option: u.o, fresh: 0, owned: v } });
    }
  }
  others.sort((a, b) => b.capacity - a.capacity || compareMachineId(a.option.id, b.option.id));
  const m: StepMachines = share
    ? { option, added: 0, newLoad: use.fresh > 0 ? sig9(use.fresh) : 0, pool: poolKey(option, step.key), ownedLoad }
    : { option, added, newLoad: added, ownedLoad };
  if (others.length > 0) m.others = others.map(({ option: o, ownedLoad: load }) => ({ option: o, ownedLoad: load }));
  const uses = [...(main.fresh > 0 || main.owned > 0 ? [main] : []), ...others.map((o) => o.use)];
  return { m, capacity, uses };
}

/** A step's option with no new load: the owned one giving it the most capacity (ties: higher tier, lower mteId), else the highest tier. */
function ownedMain(step: Step, owned: ReadonlyMap<Usable, number>): MachineOption {
  let best: { o: MachineOption; capacity: number } | undefined;
  for (const [u, v] of owned) {
    if (!(v > 0)) continue;
    const capacity = u.o.perMachine * v;
    if (best === undefined || capacity > best.capacity || (capacity === best.capacity && byTierDown(u.o, best.o) < 0)) best = { o: u.o, capacity };
  }
  return best?.o ?? ([...step.usable].map((u) => u.o).sort(byTierDown)[0] as MachineOption);
}

/** The decision's `pools` (with `model.share`) from the kept steps' entries, sorted by pool key, each pool's steps by id. */
function poolsOf(
  machines: ReadonlyMap<string, StepMachines>, addedOf: (pool: string) => number,
): Map<string, { option: MachineOption; added: number; steps: string[] }> {
  const byPool = new Map<string, Array<[string, StepMachines]>>();
  for (const [id, m] of machines) if (m.pool !== undefined) pushTo(byPool, m.pool, [id, m]);
  const pools = new Map<string, { option: MachineOption; added: number; steps: string[] }>();
  for (const key of [...byPool.keys()].sort(byString)) {
    const members = (byPool.get(key) as Array<[string, StepMachines]>).sort(([a], [b]) => byString(a, b));
    pools.set(key, { option: (members[0] as [string, StepMachines])[1].option, added: addedOf(key), steps: members.map(([id]) => id) });
  }
  return pools;
}

/** Whether a cleanroom is built: the model has one the group does not own and a kept step needs it. */
function cleanroomNeeded(model: BuildModel, steps: readonly Step[], kept: (j: number) => boolean): boolean {
  return model.cleanroom !== null && model.cleanroom.owned === 0 && steps.some((s) => s.r.needsCleanroom && kept(s.j));
}

/** What `roundUp` allocates, beside its decision: the columns of the MIP start. */
interface Allocation {
  decision: BuildDecision;
  /** Per step column: owned machines' worth per option (by its index in `model.options(id)`), and one option's new load. */
  owned: Map<number, Map<number, number>>;
  fresh: Map<number, { index: number; load: number }>;
  /** Per pool: its new machines, and (with `model.share`) the owned machines it holds. */
  added: Map<string, number>;
  held: Map<string, number>;
  /** Make N: the types it adds. */
  types: Set<MachineId>;
}

/**
 * `roundUp` (below), with the columns it fills. A step runs when `x` gives it more than `floor` runs per unit of demand
 * (TINY for a decision; 0 for a MIP start, which must give every step it runs a machine: its step binary is 1 there).
 */
function allocate(input: BuildMipInput, x: readonly number[], prefer?: (j: number) => number | undefined, floor = TINY): Allocation {
  const { model } = input;
  const D = input.demandScale;
  const { charge } = scaleOf(input);
  const steps = stepsOf(input);
  const kept = (j: number): boolean => (x[j] ?? 0) > floor;
  const support = new Set(steps.filter((s) => kept(s.j)).map((s) => s.j));
  const machines = new Map<string, StepMachines>();
  const short: string[] = [];
  const alloc: Allocation = {
    decision: { support, machines, cleanroom: cleanroomNeeded(model, steps, kept), pools: new Map() },
    owned: new Map(), fresh: new Map(), added: new Map(), held: new Map(), types: new Set(),
  };
  const preferred = (step: Step, among: readonly MachineOption[]): MachineOption | undefined => {
    const index = prefer?.(step.j);
    const o = index === undefined ? undefined : step.options[index];
    return o !== undefined && among.includes(o) ? o : undefined;
  };

  if (model.mode === 'makeN') {
    for (const step of steps) {
      if (!kept(step.j) || step.options.length === 0) continue;
      const owned = ownedPick(step.options);
      if (owned !== undefined) {
        machines.set(step.r.id, { option: owned, added: 0, newLoad: 0, ownedLoad: owned.owned });
        continue;
      }
      const choices = step.options.filter(adds);
      const again = choices.filter((o) => alloc.types.has(o.id));
      const pick = preferred(step, choices) ?? [...(again.length > 0 ? again : choices)].sort(byBuildUp)[0];
      if (pick === undefined) {
        short.push(step.r.id);
        continue;
      }
      alloc.types.add(pick.id);
      machines.set(step.r.id, { option: pick, added: 1, newLoad: 1, ownedLoad: 0 });
    }
    if (short.length > 0) alloc.decision.short = short;
    return alloc;
  }

  const eps = floor * D;
  const free = new Map<MachineId, number>();   // per id: owned machines no pool holds (direct: none taken yet)
  const used = new Map<string, number>();   // per pool: owned machines' worth its steps use
  const load = new Map<string, number>();   // per pool: new machines' worth its steps use
  const uses: StepUse[] = [];
  // The steps none of whose options can add machines take their owned ones first, then the others, each group in id
  // order: a step that can add machines would otherwise take an owned machine such a step needs and leave it short.
  const addsNone = (step: Step): boolean => !step.usable.some((u) => adds(u.o));
  for (const step of [...steps.filter(addsNone), ...steps.filter((s) => !addsNone(s))]) {
    if (!kept(step.j) || step.usable.length === 0) continue;
    let r = (x[step.j] ?? 0) * D;
    const owned = new Map<Usable, number>();
    for (const u of step.usable.filter((v) => v.o.owned > 0).sort(byCapacity)) {
      if (!(r > eps)) break;
      const m = u.o.id;
      const rho = u.o.perMachine;
      const left = free.get(m) ?? ownedOf(model, u.o);
      let t: number;
      if (model.share) {
        const room = (alloc.held.get(u.pool) ?? 0) - (used.get(u.pool) ?? 0);
        t = Math.min(room + left, r / rho);
        if (!(t > 0)) continue;
        if (t > room) {
          const join = Math.min(left, machinesFor(t - room));
          alloc.held.set(u.pool, (alloc.held.get(u.pool) ?? 0) + join);
          free.set(m, left - join);
        } else {
          free.set(m, left);
        }
        used.set(u.pool, (used.get(u.pool) ?? 0) + t);
      } else {
        t = Math.min(left, machinesFor(r / rho));
        if (!(t > 0)) continue;
        free.set(m, left - t);
      }
      owned.set(u, (owned.get(u) ?? 0) + t);
      r = Math.max(0, r - t * rho);
    }
    alloc.owned.set(step.j, new Map([...owned].map(([u, t]) => [u.index, t])));
    let fresh = 0;
    let option: MachineOption | undefined;
    if (r > eps) {
      const choices = step.usable.filter((u) => adds(u.o));
      const want = preferred(step, choices.map((u) => u.o));
      const cost = (u: Usable): number => {
        const before = load.get(u.pool) ?? 0;
        return blockCost(u.o, charge) * (machinesFor(before + r / u.o.perMachine) - machinesFor(before));
      };
      const pick = want !== undefined ? choices.find((u) => u.o === want)
        : [...choices].sort((a, b) => cost(a) - cost(b) || b.o.perMachine - a.o.perMachine || compareMachineId(a.o.id, b.o.id) || a.o.tier - b.o.tier || a.index - b.index)[0];
      if (pick === undefined) {
        short.push(step.r.id);
      } else {
        fresh = r / pick.o.perMachine;
        option = pick.o;
        load.set(pick.pool, (load.get(pick.pool) ?? 0) + fresh);
        alloc.fresh.set(step.j, { index: pick.index, load: fresh });
      }
    }
    uses.push({ step, option: option ?? ownedMain(step, owned), fresh, owned });
  }
  uses.sort((a, b) => a.step.j - b.step.j);   // `machines` in id order
  for (const [pool, l] of load) alloc.added.set(pool, machinesFor(l));
  const capacity = new Map<string, number>();
  const holders = new Map<string, HolderUse[]>();
  for (const use of uses) {
    const pool = poolOf(model, use.step.r.id, use.step.key, use.option);
    const entry = stepMachines(model, use, use.fresh > 0 ? alloc.added.get(pool) ?? 0 : 0);
    machines.set(use.step.r.id, entry.m);
    capacity.set(use.step.r.id, entry.capacity);
    holders.set(use.step.r.id, entry.uses);
  }
  alloc.decision.capacity = capacity;
  alloc.decision.uses = holders;
  if (model.share) alloc.decision.pools = poolsOf(machines, (pool) => alloc.added.get(pool) ?? 0);
  if (short.length > 0) alloc.decision.short = short;
  return alloc;
}

/**
 * Whole machines for the runs `x` (main columns, at unit demand) gives each step recipe, without a MIP: the MIP's start
 * (from S1) and the deterministic fallback (from the LP relaxation, or S1) when the MIP does not end in time. Step
 * recipes with `x_j > 1e-9`, runs `r = x_j·D`, first the steps none of whose options can add machines and then the
 * others, each group in id order (so a step that can add machines never takes an owned machine that a step which cannot
 * add needs; among the latter, id order may still leave one short where each has owned machines of several types):
 * first the owned capacity, options with owned machines by runs a second descending then lower mteId, each taking
 * `min(left, r/ρ)` machines' worth (with `model.share`: `left` = the room in the owned machines its pool holds plus the
 * machines of its type no pool holds yet, which then join its pool) or that many whole machines (without), then the rest
 * as new capacity of one option — `prefer(j)` (an index in `model.options(id)`) when it can add, else the one that adds
 * the least to its pool, each new machine at its build and the step charge on its block (`blockCost`; ties: more runs
 * a second, lower mteId) — whose pool then has the whole machines its
 * steps' load needs (at least one for any load). A step with runs left and no option that can add is `short`;
 * `machines` lists the steps in id order. Make N: an owned option (highest tier, then lowest mteId), else a type an
 * earlier step added, else the option with the lowest build (then most runs a second, lowest mteId). Runs per second up
 * to 1e-9 × D count as none (per unit of target). Owned machines go first: one costs no build and, in a running line,
 * OWNED_STEP_SHARE of a block's step charge (ledger 265), less than a new machine of its option; where many slow owned
 * machines cost more than a few new fast ones, the rounding is an upper bound that `rounded` and `startAt` price with
 * that share and the MIP's search improves on.
 */
export function roundUp(input: BuildMipInput, x: readonly number[], prefer?: (j: number) => number | undefined): BuildDecision {
  return allocate(input, x, prefer).decision;
}

/**
 * Branch-and-bound nodes `ownedOnlyMip`'s model may use: a node limit, never a time limit, so the plan is deterministic
 * (like STEP_MIP_MAX_NODES). Its whole columns are the holders of the owned machines the group cannot build — a handful
 * on real lines (the user's Electronic Circuit with one Tree Growth Simulator: two saplings, one machine) — so it ends
 * long before this.
 */
export const OWNED_MIP_MAX_NODES = 1000;

/**
 * 12 x 17 Task 11 (F-A): the steps only owned machines that cannot be built here can run (`bounded`: solve.ts
 * `boundOwnedOnly`) on whole machines, as `roundUp` holds them — a step's own machines of one option, or with
 * `model.share` its sharing pool's (an owned machine serves one sharing key) — where each one's column bound alone, all of
 * those machines, lets two of them count on the same ones, so that `roundUp` leaves one short. The model: the least raw
 * material over the main LP with, per holder of such a step's owned option, a whole count of its machines (`n_h`), those
 * of one type at most the group's together, the machines' worth each step takes of each of its holders (`ℓ`, at most
 * `n_h` per holder together) and each step's runs within what they do (`D·x_j ≤ Σ ρ·ℓ`), within OWNED_MIP_MAX_NODES.
 * `bounds` reads a solution: per step of `bounded`, the runs per unit of demand its share of its holders' machines does
 * (each holder's machines split by what the solution gave its steps, the spare ones alike), which no later stage can run
 * past whole machines with. Undefined when no step of `bounded` has an owned option.
 */
export function ownedOnlyMip(
  lp: MainLp, model: BuildModel, demandScale: number, bounded: readonly number[],
): { model: LpModel; bounds(x: readonly number[]): Map<number, number> } | undefined {
  const D = demandScale;
  const width = lp.rawCost.length;
  /** Per step and owned option: its step column and runs a second a machine; its load column is `width` + its index. */
  const uses: Array<{ j: number; perMachine: number }> = [];
  /** Per holder: its type, the group's machines of it, and its uses (their indices). */
  const holders: Array<{ id: MachineId; owned: number; uses: number[] }> = [];
  const holderAt = new Map<string, number>();
  for (const j of bounded) {
    const r = lp.recipes[j];
    if (r === undefined) continue;
    const key = model.sharingKey(r.id);
    for (const o of model.options(r.id)) {
      if (!(o.perMachine > 0) || !Number.isFinite(o.perMachine) || !(o.owned > 0)) continue;
      const pool = poolOf(model, r.id, key, o);
      let h = holderAt.get(pool);
      if (h === undefined) {
        h = holders.length;
        holderAt.set(pool, h);
        holders.push({ id: o.id, owned: ownedOf(model, o), uses: [] });
      }
      (holders[h] as (typeof holders)[number]).uses.push(uses.length);
      uses.push({ j, perMachine: o.perMachine });
    }
  }
  if (uses.length === 0) return undefined;
  const firstHolder = width + uses.length;
  const all = firstHolder + holders.length;
  const rows: LpRow[] = [...lp.rows];
  for (const j of bounded) {
    const takes = uses.flatMap((u, i): Array<[number, number]> => (u.j === j ? [[width + i, -u.perMachine]] : []));
    rows.push({ lower: -Infinity, upper: 0, entries: [[j, D], ...takes] });
  }
  const types = new Map<MachineId, { owned: number; holders: number[] }>();
  holders.forEach((h, k) => {
    rows.push({ lower: -Infinity, upper: 0, entries: [...h.uses.map((i): [number, number] => [width + i, 1]), [firstHolder + k, -1]] });
    const type = types.get(h.id);
    if (type === undefined) types.set(h.id, { owned: h.owned, holders: [k] });
    else type.holders.push(k);
  });
  for (const [, type] of [...types].sort(([a], [b]) => compareMachineId(a, b))) {
    rows.push({ lower: -Infinity, upper: type.owned, entries: type.holders.map((k): [number, number] => [firstHolder + k, 1]) });
  }
  return {
    model: {
      sense: 'min', colCost: [...lp.rawCost, ...new Array<number>(all - width).fill(0)], colLower: new Array<number>(all).fill(0),
      colUpper: [...lp.upper, ...new Array<number>(uses.length).fill(Infinity), ...holders.map((h) => h.owned)], rows,
      integer: new Array<boolean>(all).fill(false).fill(true, firstHolder), maxNodes: OWNED_MIP_MAX_NODES,
    },
    bounds: (x) => {
      const out = new Map<number, number>(bounded.map((j) => [j, 0]));
      holders.forEach((h, k) => {
        const machines = Math.max(0, Math.round(x[firstHolder + k] ?? 0));
        const load = (i: number): number => Math.max(0, x[width + i] ?? 0);
        let used = 0;
        for (const i of h.uses) used += load(i);
        // Within the MIP's tolerance its loads may pass the machines by a hair: scaled to them, never past them.
        const scale = used > machines ? machines / used : 1;
        const spare = (machines - used * scale) / h.uses.length;
        for (const i of h.uses) {
          const u = uses[i] as (typeof uses)[number];
          out.set(u.j, (out.get(u.j) ?? 0) + (u.perMachine * (load(i) * scale + spare)) / D);
        }
      });
      return out;
    },
  };
}

/**
 * What the later stages may run on (`laterRoom`; rate mode, nothing in Make N): the decision's machines per holder, and
 * what may grow for nothing in the tie stage (`withoutTiedPurchases`, solve.ts).
 */
export interface LaterRoom {
  /**
   * The rows: per holder of machines its steps' runs within its machines plus `grants` (whole owned machines more),
   * `Σ_j D·x_j / ρ_j ≤ machines + grant − what steps on several holders take of it` over the steps that run on it alone;
   * per step on several holders its runs within what its machines do, unrounded (`BuildDecision.capacity`).
   */
  rows(grants?: ReadonlyMap<string, number>): LpRow[];
  /**
   * `grants`, and for the holder of each step column of `makers` that runs on one holder and may grow for nothing what it
   * may take more: the owned machines of its type that neither the decision nor `grants` uses, whole. Steps by column; the
   * first takes all of a type's. A new machine never comes for nothing (fix wave 2 (a): its block pays the step charge,
   * whatever it costs to build), so only owned ones grow a holder here, and only at step charge 0: with a step charge an
   * owned block pays OWNED_STEP_SHARE of it (ledger 265), so none grows one and `grants` come back as they are.
   */
  widen(makers: readonly number[], grants: ReadonlyMap<string, number>): Map<string, number>;
  /** `grants` cut to the whole machines `x` uses beyond each holder's own (left out where it uses no more). */
  trim(grants: ReadonlyMap<string, number>, x: readonly number[]): Map<string, number>;
}

/** One holder of `laterRoom`: its option, its machines (whole), what steps on several holders take of it, its other steps. */
interface Holder {
  key: string; option: MachineOption; machines: number; fixed: number; fresh: number; owned: number;
  simple: Array<{ j: number; perMachine: number }>;
}

/**
 * The machines a decision leaves the later stages (rate mode; none in Make N, whose machines bound no runs), per holder
 * (`HolderUse`): with `model.share` a sharing pool — its new machines (`pools`' count) and the owned ones it holds
 * (whole: an owned machine serves one sharing key) — so the steps of a pool share all its room as the build MIP let them
 * (each step's own share of it held the base and the tie stage to the decision's split, and a tie its pool had room for
 * went to buying); without, each step's own machines of one option. A step on several holders (owned machines of another
 * option beside its own, `others`) keeps what its machines do. In the tie stage a holder may grow for nothing (`widen`):
 * at step charge 0, by the owned machines of its type the decision leaves idle, a whole number of them (`trim`), so the
 * plan's own machine assignment (machines.ts `assignOwned`) adds no new machine — every new one pays the step charge on
 * its block (fix wave 2 (a); 1c794df also let it grow by machines that build for nothing), and with a step charge so does
 * every owned one, OWNED_STEP_SHARE of it (ledger 265), so a tie that needs another machine, new or owned, is the build
 * MIP's to weigh.
 */
export function laterRoom(input: BuildMipInput, decision: BuildDecision): LaterRoom {
  const { lp, model } = input;
  const D = input.demandScale;
  if (model.mode !== 'rate') return { rows: () => [], widen: (_, grants) => new Map(grants), trim: () => new Map() };
  /** Whether an owned block pays its share of the step charge (ledger 265), so no machine comes for nothing. */
  const charged = input.stepCharge > 0;
  const holders = new Map<string, Holder>();
  const holderOf = new Map<number, Holder>();
  const bounded: Array<{ j: number; capacity: number }> = [];
  const hold = (use: HolderUse): Holder => {
    let h = holders.get(use.holder);
    if (h === undefined) holders.set(use.holder, (h = { key: use.holder, option: use.option, machines: 0, fixed: 0, fresh: 0, owned: 0, simple: [] }));
    h.fresh += use.fresh;
    h.owned += use.owned;
    return h;
  };
  lp.recipes.forEach((r, j) => {
    const m = decision.machines.get(r.id);
    if (m === undefined || !decision.support.has(j)) return;
    const uses = decision.uses?.get(r.id) ?? [];
    const only = uses.length === 1 ? (uses[0] as HolderUse) : undefined;
    if (only !== undefined) {
      const h = hold(only);
      h.simple.push({ j, perMachine: only.option.perMachine });
      holderOf.set(j, h);
      return;
    }
    for (const use of uses) hold(use).fixed += use.fresh + use.owned;
    let capacity = decision.capacity?.get(r.id);
    if (capacity === undefined) {
      capacity = m.option.perMachine * (m.newLoad + m.ownedLoad);
      for (const o of m.others ?? []) capacity += o.option.perMachine * o.ownedLoad;
    }
    bounded.push({ j, capacity });
  });
  /** Per type, the owned machines the holders use. */
  const held = new Map<MachineId, number>();
  for (const h of holders.values()) {
    h.machines = (model.share ? (decision.pools.get(h.key)?.added ?? 0) : h.fresh) + machinesFor(h.owned);
    held.set(h.option.id, (held.get(h.option.id) ?? 0) + machinesFor(h.owned));
  }
  /** What `h` may take more for nothing beside `grants`: the owned machines of its type nobody uses. */
  const freeFor = (h: Holder, grants: ReadonlyMap<string, number>): number => {
    const ht = h.option.id;
    let given = held.get(ht) ?? 0;
    for (const [key, g] of grants) {
      const hh = holders.get(key);
      if (hh !== undefined && hh.option.id === ht) given += g;
    }
    return Math.max(0, ownedOf(model, h.option) - given);
  };
  return {
    rows: (grants = new Map()) => {
      const rows: LpRow[] = [];
      for (const key of [...holders.keys()].sort(byString)) {
        const h = holders.get(key) as Holder;
        if (h.simple.length === 0) continue;
        const room = h.machines + (grants.get(key) ?? 0) - h.fixed;
        const one = h.simple.length === 1 ? (h.simple[0] as { j: number; perMachine: number }) : undefined;
        rows.push(one !== undefined
          ? { lower: -Infinity, upper: one.perMachine * room, entries: [[one.j, D]] }
          : { lower: -Infinity, upper: room, entries: h.simple.map((s): [number, number] => [s.j, D / s.perMachine]) });
      }
      for (const b of bounded) rows.push({ lower: -Infinity, upper: b.capacity, entries: [[b.j, D]] });
      return rows;
    },
    widen: (makers, grants) => {
      const out = new Map(grants);
      if (charged) return out;
      for (const j of [...makers].sort((a, b) => a - b)) {
        const h = holderOf.get(j);
        if (h === undefined) continue;
        const more = freeFor(h, out);
        if (more >= 1) out.set(h.key, (out.get(h.key) ?? 0) + Math.floor(more));
      }
      return out;
    },
    trim: (grants, x) => {
      const out = new Map<string, number>();
      for (const [key, grant] of grants) {
        const h = holders.get(key);
        if (h === undefined || !(grant > 0)) continue;
        let used = h.fixed;
        for (const s of h.simple) used += (D * (x[s.j] ?? 0)) / s.perMachine;
        const over = used - h.machines;
        if (over > WHOLE) out.set(key, Math.min(grant, Math.ceil(over - WHOLE)));
      }
      return out;
    },
  };
}

/** One (step, option) pair of the MIP: its pool and its columns of new (`a`) and owned (`q`) machines and its option binary (`w`). */
interface Member { u: Usable; cap: number /* X·D/ρ: the most machines' worth it may use */; a?: number; q?: number; w?: number }
interface Pool { key: string; option: MachineOption; members: Member[]; n?: number; u?: number }

/**
 * A step whose machines the MIP prices from their builds alone (`layoutOf`: rate mode without sharing, no owned option,
 * S1's runs within one machine of its fastest option), each machine at its build and the step charge on its block
 * (`blockCost`, called its build here): its first machine at the build S1's runs need (`first`, on its
 * step binary: `cheapestAdd`'s machines for them; the least build of its options where S1 runs it not at all), more runs
 * at the least build per run a second of its options (`perRun`) on a continuous column `e`, so `max(first, perRun ×
 * runs)`. That is what its machines cost at S1's runs and, where S1's runs fit one machine of its option that builds
 * one for least, at any runs up to that machine's; elsewhere it is off by less than one machine's build (above at fewer
 * runs than S1's, below at more), so the model, its optimum and its bound hold for this pricing, and `buildMip`'s
 * `exactCost` re-prices a decision. Pricing such a step at the least build alone made one that needs a dearer, faster machine look cheaper than
 * a rival it is not; giving every step whose S1 runs pass one machine of its least-build option per-option columns
 * instead left the root node a harder model and worse plans (Microprocessor HV avoiding Diamond 16 % dearer).
 */
interface Light {
  first: number; perRun: number; e: number; step: Step;
  // optional additions (the lite relaxation, `BuildMipInput.lite`)
  /** Its owned options: the column of their whole machines (`q`), their runs a second each and the option's index. */
  owned?: Array<{ q: number; rho: number; index: number }>;
  /** With owned options, the binary of its first new block (`first` is then 0 on its step binary) and that block's build. */
  v?: number; fresh?: number;
}

/** The MIP's columns and rows, and where each part of the model sits. */
interface Layout {
  sigma: number /* σ: the raw material one unit of the objective stands for */;
  charge: number /* the step charge on one new machine block, in raw material (`Scale`) */;
  steps: Step[]; members: Map<number, Member[]>; light: Map<number, Light>; pools: Map<string, Pool>;
  z: Map<MachineId, number> /* Make N: id → column */; y: Map<number, number> /* step column → column */; c?: number;
  derived: Array<{ j: number; col: number; weight: number }>;
  /** Best multi-output's source binaries (`BuildMipInput.sources`, add-on 17): purchase column → its binary; the last columns. */
  sources: Array<{ j: number; col: number }>;
  colCost: number[]; colUpper: number[]; integer: boolean[]; rows: LpRow[];
}

/**
 * Whether new machines of `o` always cost no more than those of `other`, whatever runs a step gives them, so a MIP whose
 * steps have their own new machines (rate mode without sharing) never needs `other`'s: `o` is at least as fast and no
 * dearer, one of the two strictly; or `other` is a whole number r ≥ 2 of times as fast and dearer than r of `o` (r of
 * `o` then do the work of one of `other` for less) — a machine's cost being its build and the step charge on its block
 * (`blockCost`), so r machines pay r charges. `roundUp` never picks such an `other` either: it takes the option that
 * adds the least of that cost to the step, then the faster. Owned machines of `other` keep their own column (`q`), which
 * this never prunes, so an owned block's share of the charge (ledger 265) leaves the rule as it is.
 */
function cheaperToAdd(o: MachineOption, other: MachineOption, charge: number): boolean {
  if (o.perMachine >= other.perMachine && o.solveBuild <= other.solveBuild) return o.perMachine > other.perMachine || o.solveBuild < other.solveBuild;
  const ratio = other.perMachine / o.perMachine;
  const whole = Math.round(ratio);
  return whole >= 2 && Math.abs(ratio - whole) <= WHOLE * ratio && blockCost(o, charge) * whole < blockCost(other, charge);
}

/**
 * With sharing, the pools whose new machines another pool always builds for less (`cheaperToAdd`'s rule for whole
 * pools, each machine at its build and the step charge on its block): every step that could add machines to the pool
 * could add them to that other pool too, a whole number r ≥ 1 of the other's machines do the work of one of its own for
 * each of them, and r of the other cost less than one of its own (with r = 1: no dearer and slower for none, one of the
 * two strictly). Moving a solution's new loads from such a pool to the other never costs more (ceil(a + b) ≤ ceil(a) +
 * ceil(b)), so the MIP gives it no new-machine columns, and `roundUp`, which takes the option that adds the least of
 * that cost, never puts load there either. The owned machines a pool holds (`u`, at ledger 265's share of the charge)
 * stay where they are, so that move leaves their cost alone.
 */
function outdonePools(steps: readonly Step[], charge: number): Set<string> {
  const byPool = new Map<string, Array<{ step: Step; u: Usable }>>();
  for (const step of steps) for (const u of step.usable) if (adds(u.o)) pushTo(byPool, u.pool, { step, u });
  /** A pool's build per machine in the MIP: the dearest of its members' options. */
  const buildOf = new Map([...byPool].map(([key, members]) => [key, Math.max(...members.map(({ u }) => u.o.solveBuild))]));
  const outdone = new Set<string>();
  for (const [key, members] of byPool) {
    const first = members[0] as { step: Step; u: Usable };
    const others = new Set(first.step.usable.filter((v) => v !== first.u && adds(v.o)).map((v) => v.pool));
    for (const other of [...others].sort(byString)) {
      if (other === key) continue;
      let ratio = 0;
      let cheapest = Infinity;
      let strict = false;
      const covered = members.every(({ step, u }) => {
        const v = step.usable.find((w) => w.pool === other && adds(w.o));
        if (v === undefined) return false;
        ratio = Math.max(ratio, u.o.perMachine / v.o.perMachine);
        cheapest = Math.min(cheapest, u.o.solveBuild);
        strict ||= v.o.perMachine > u.o.perMachine;
        return true;
      });
      if (!covered) continue;
      const dearest = buildOf.get(other) ?? Infinity;
      const whole = Math.max(1, Math.ceil(ratio - WHOLE * ratio));
      if (whole === 1 ? dearest < cheapest || (dearest <= cheapest && strict) : (dearest + charge) * whole < cheapest + charge) {
        outdone.add(key);
        break;
      }
    }
  }
  return outdone;
}

/** Of two options at one build, whether `u` comes before `best`: the faster, then the lower id, tier and index. */
function before(u: Usable, best: Usable): boolean {
  return (u.o.perMachine - best.o.perMachine || compareMachineId(best.o.id, u.o.id) || best.o.tier - u.o.tier || best.index - u.index) > 0;
}

/**
 * The new machines `r` runs a second of a step take when they are all of one option and none is owned: the option whose
 * machines cost least, each at its build and the step charge on its block (`blockCost`), then the fastest, the lower
 * mteId, tier and index (`roundUp`'s choice), and how many.
 */
function cheapestAdd(step: Step, r: number, charge: number): { u: Usable; added: number } | undefined {
  let best: { u: Usable; added: number; cost: number } | undefined;
  for (const u of step.usable) {
    if (!adds(u.o)) continue;
    const added = machinesFor(r / u.o.perMachine);
    const cost = blockCost(u.o, charge) * added;
    if (best === undefined || cost < best.cost || (cost === best.cost && before(u, best.u))) best = { u, added, cost };
  }
  return best === undefined ? undefined : { u: best.u, added: best.added };
}

/**
 * Per good row of the main LP, the step recipes (columns) that can supply the good when the line cannot buy it: the
 * ones that make it, and for an ore-dictionary slot's good (only conversions make it) the ones that supply an option it
 * converts; null when the line can buy it or an option it converts from, or (add-on 17) a capped free supply gives it
 * (then no step need run for it).
 */
function suppliersOf(lp: MainLp): Array<Set<number> | null> {
  const rowOf = new Map(lp.goods.map((key, g) => [key, g]));
  const out: Array<Set<number> | null | undefined> = lp.goods.map(() => undefined);
  const supply = (g: number, open: Set<number>): Set<number> | null => {
    const known = out[g];
    if (known !== undefined) return known;
    if (open.has(g)) return new Set();   // a conversion cycle supplies nothing new
    const row = lp.rows[g] as LpRow;
    let found: Set<number> | null = new Set<number>();
    open.add(g);
    for (const [j, c] of row.entries) {
      // a purchase, or a supply (the columns after the sinks)
      if ((j >= lp.firstBuy && j < lp.firstSink) || j >= lp.firstSupply) {
        found = null;
        break;
      }
      const r = j < lp.firstBuy ? lp.recipes[j] : undefined;
      if (r === undefined || !(c > 0)) continue;
      if (r.kind === 'recipe') {
        found.add(j);
        continue;
      }
      for (const [key, coefficient] of r.coeffs) {
        const h = rowOf.get(key);
        if (!(coefficient < 0) || h === undefined) continue;
        const from = supply(h, open);
        if (from === null) {
          found = null;
          break;
        }
        for (const i of from) found.add(i);
      }
      if (found === null) break;
    }
    open.delete(g);
    out[g] = found;
    return found;
  };
  return lp.goods.map((_, g) => supply(g, new Set()));
}

/** The MIP's layout; R3's derived-purchase binaries only `withDerived` (`buildMip`). */
function layoutOf(input: BuildMipInput, withDerived: boolean): Layout {
  const { lp, model } = input;
  const D = input.demandScale;
  const width = lp.rawCost.length;
  const rate = model.mode === 'rate';
  const { F, sigma, k, charge, perBlock } = scaleOf(input);
  let largest = 0;
  for (let j = 0; j < lp.firstBuy; j++) largest = Math.max(largest, input.x1[j] ?? 0);
  const X = STEP_BIG_M * largest;

  const colCost = input.s1 > TINY
    ? lp.rawCost.map((_, j) => k * (input.columnCost[j] ?? 0))
    : lp.rawCost.map((c) => (F * c) / sigma);
  // Add-on 17: a crop farm's crop sticks and soil are built with its runs (rate mode), so they weigh on its column.
  for (const { j, perRun } of input.plantings ?? []) colCost[j] = (colCost[j] ?? 0) + (perRun * D) / sigma;
  const colUpper = [...lp.upper];
  const integer = new Array<boolean>(width).fill(false);
  const column = (cost: number, upper: number, whole: boolean): number => {
    colCost.push(cost);
    colUpper.push(upper);
    integer.push(whole);
    return colCost.length - 1;
  };
  const rows: LpRow[] = [...lp.rows];
  // Fix wave 3 (A): the raw cap. Every start the build stage gives is within it (S1, the leanest line, the sparse plan
  // where it is), so the MIP always has a plan.
  if (input.rawBound !== undefined) {
    const entries = lp.rawCost.flatMap((c, j): Array<[number, number]> => (c === 0 ? [] : [[j, c]]));
    if (entries.length > 0) rows.push({ lower: -Infinity, upper: input.rawBound * (1 + BIG_M_SLACK) + TINY, entries });
  }
  const steps = stepsOf(input);

  // Rate mode: new and owned machines per (step, option), the option binaries, then per pool its new machines and, with
  // `model.share`, the owned machines it holds. An option whose new machines another of the step's options always builds
  // for less (`cheaperToAdd`; with sharing a whole pool another pool outdoes, `outdonePools`) gets none. A whole owned
  // machine costs OWNED_STEP_SHARE of a new block's step charge (ledger 265; `ownedBlock`, 0 at step charge 0): on its
  // step's column without sharing, on the owned machines its pool holds with it.
  const ownedBlock = rate ? OWNED_STEP_SHARE * perBlock : 0;
  const members = new Map<number, Member[]>();
  const light = new Map<number, Light>();
  const pools = new Map<string, Pool>();
  /** Without sharing, a step none of whose options is owned and whose S1 runs fit one machine of its fastest option. */
  const lightStep = (step: Step): boolean => {
    if (model.share || step.usable.some((u) => u.o.owned > 0)) return false;
    let fastest = 0;
    for (const u of step.usable) if (adds(u.o)) fastest = Math.max(fastest, u.o.perMachine);
    return fastest > 0 && (input.x1[step.j] ?? 0) * D <= fastest * (1 + WHOLE);
  };
  // The lite relaxation (`BuildMipInput.lite`): every step with machine options light, its owned machines per type.
  const lite = input.lite === true && rate && !model.share;
  const isLight = (step: Step): boolean => (lite ? step.usable.length > 0 : lightStep(step));
  const liteOwned = new Map<MachineId, { total: number; cols: number[] }>();
  if (rate) {
    const byPool = new Map<string, Member[]>();
    const outdone = model.share ? outdonePools(steps, charge) : new Set<string>();
    for (const step of steps) {
      if (isLight(step)) {
        let first = Infinity;
        let perRun = Infinity;
        for (const u of step.usable) {
          if (!adds(u.o)) continue;
          first = Math.min(first, blockCost(u.o, charge));
          perRun = Math.min(perRun, blockCost(u.o, charge) / u.o.perMachine);
        }
        // The lite: a step the MIP prices by its pools first pays the least block, never more than any of its machines.
        const atS1 = (!lite || lightStep(step)) && (input.x1[step.j] ?? 0) > TINY ? cheapestAdd(step, (input.x1[step.j] ?? 0) * D, charge) : undefined;
        if (atS1 !== undefined) first = blockCost(atS1.u.o, charge) * atS1.added;
        const owned: NonNullable<Light['owned']> = [];
        if (lite) {
          for (const u of step.usable) {
            if (!(u.o.owned > 0)) continue;
            const q = column(ownedBlock, u.o.owned, true);
            owned.push({ q, rho: u.o.perMachine, index: u.index });
            const type = liteOwned.get(u.o.id) ?? { total: ownedOf(model, u.o), cols: [] };
            type.cols.push(q);
            liteOwned.set(u.o.id, type);
          }
        }
        if (!Number.isFinite(first)) {
          first = 0;   // only owned machines (the lite): its runs within them
          perRun = 0;
        }
        const e = column(1 / sigma, Infinity, false);
        if (owned.length === 0) light.set(step.j, { first, perRun, e, step });
        else light.set(step.j, { first: 0, perRun, e, step, owned, ...(first > 0 ? { v: column(first / sigma, 1, true), fresh: first } : {}) });
        continue;
      }
      const list: Member[] = [];
      for (const u of step.usable) {
        const member: Member = { u, cap: (X * D) / u.o.perMachine };
        const beaten = model.share ? outdone.has(u.pool) : step.usable.some((v) => v !== u && adds(v.o) && cheaperToAdd(v.o, u.o, charge));
        if (adds(u.o) && !beaten) member.a = column(0, member.cap, false);
        if (u.o.owned > 0) member.q = column(model.share ? 0 : ownedBlock, u.o.owned, !model.share);
        if (member.a === undefined && member.q === undefined) continue;
        list.push(member);
        pushTo(byPool, u.pool, member);
      }
      const adders = list.filter((m) => m.a !== undefined);
      if (adders.length >= 2) {
        for (const m of adders) m.w = column(0, 1, true);
        rows.push({ lower: -Infinity, upper: 1, entries: adders.map((m): [number, number] => [m.w as number, 1]) });
        for (const m of adders) rows.push({ lower: -Infinity, upper: 0, entries: [[m.a as number, 1], [m.w as number, -m.cap]] });
      }
      members.set(step.j, list);
    }
    for (const key of [...byPool.keys()].sort(byString)) {
      const list = byPool.get(key) as Member[];
      const pool: Pool = { key, option: (list[0] as Member).u.o, members: list };
      const adders = list.filter((m) => m.a !== undefined);
      if (adders.length > 0) {
        let most = 0;
        let build = 0;
        for (const m of adders) {
          most += Math.ceil(m.cap);
          build = Math.max(build, m.u.o.solveBuild);
        }
        pool.n = column((build + charge) / sigma, most, true);
        rows.push({ lower: -Infinity, upper: 0, entries: [...adders.map((m): [number, number] => [m.a as number, 1]), [pool.n, -1]] });
      }
      pools.set(key, pool);
    }
    // The lite: a type's owned machines, whole per step, within the count the group owns.
    for (const id of [...liteOwned.keys()].sort(compareMachineId)) {
      const type = liteOwned.get(id) as { total: number; cols: number[] };
      rows.push({ lower: -Infinity, upper: type.total, entries: type.cols.map((c): [number, number] => [c, 1]) });
    }
    // Owned machines: per type, whole machines per step without sharing; with it, per pool of the type the owned
    // machines it holds (a column when two or more pools of the type have steps, or when owned machines pay their
    // share of the step charge, else all of them).
    const byType = new Map<MachineId, Pool[]>();
    for (const pool of pools.values()) if (pool.members.some((m) => m.q !== undefined)) pushTo(byType, pool.option.id, pool);
    for (const id of [...byType.keys()].sort(compareMachineId)) {
      const typePools = byType.get(id) as Pool[];
      const total = ownedOf(model, (typePools[0] as Pool).option);
      const owners = typePools.flatMap((p) => p.members.filter((m) => m.q !== undefined));
      if (!model.share) {
        rows.push({ lower: -Infinity, upper: total, entries: owners.map((m): [number, number] => [m.q as number, 1]) });
        continue;
      }
      const several = typePools.length >= 2;
      const held = several || ownedBlock > 0;
      for (const pool of typePools) {
        const entries = pool.members.flatMap((m): Array<[number, number]> => (m.q === undefined ? [] : [[m.q, 1]]));
        if (held) pool.u = column(ownedBlock, total, true);
        rows.push({ lower: -Infinity, upper: held ? 0 : total, entries: held ? [...entries, [pool.u as number, -1]] : entries });
      }
      if (several) rows.push({ lower: -Infinity, upper: total, entries: typePools.map((p): [number, number] => [p.u as number, 1]) });
    }
    // One load row per step: its runs within the new and owned machines it uses.
    for (const step of steps) {
      const list = members.get(step.j) ?? [];
      if (list.length === 0) continue;
      const entries: Array<[number, number]> = [[step.j, D]];
      for (const m of list) {
        if (m.a !== undefined) entries.push([m.a, -m.u.o.perMachine]);
        if (m.q !== undefined) entries.push([m.q, -m.u.o.perMachine]);
      }
      rows.push({ lower: -Infinity, upper: 0, entries });
    }
  }

  // One binary per step recipe, 1 where it runs. The step charge is paid per machine block (fix wave 2 (a): on a pool's
  // new machines, a light step's machines and Make N's added types above; owned machines OWNED_STEP_SHARE of it, ledger
  // 265), so a step's binary carries it only where the step runs on no machine the MIP counts — by hand or on another
  // pseudo machine — once, a crafting-table step `handWeight` times (one no Auto Workbench runs, `LpRecipe.byHand`,
  // `byHandWeight` times: controller ruling 214), at a block's charge in σ (`perBlock`: `stepCharge`, or more where fix
  // wave 3 (B2) re-bases it). The leanest line pays the project's charge here (`pseudoCharge`, F3b), and a crafting-table
  // step at least `byHandFloor` (U2). (A fewest-recipes tie-break of 1e-6 on every binary made the root
  // node of Good Electronic Circuit HV take 3.9 s instead of 2.5 s for the same plan, and decided no plan.)
  const y = new Map<number, number>();
  for (const s of steps) {
    const first = light.get(s.j)?.first ?? 0;
    const blockCharge = Math.max(input.pseudoCharge ?? perBlock, s.r.mapId === 'crafting' ? input.byHandFloor ?? 0 : 0);
    const pseudo = s.usable.length === 0
      ? blockCharge * stepWeight(s.r, { hand: input.handWeight, byHand: input.byHandWeight ?? 1 }) : 0;
    const col = column(pseudo + first / sigma, 1, true);
    y.set(s.j, col);
    rows.push({ lower: -Infinity, upper: 0, entries: [[s.j, 1], [col, -X]] });
  }
  // On an AE2 line (`model.share`) the job crafts each item through the first pattern that makes it (layout/feeding/sim/
  // ae2.ts), so at most one step makes an item good as its main output: a second maker would never be fed (12 x 17 F6, the
  // controller's ruling: where the raw cap forced a split, AE2 takes more machines rather than more raw material). A farm
  // is no pattern (what it sends the line comes in as a raw input, architecture §11.45 (7)), so its column is left out
  // (12 x 17 ruling R7): the makers are those `oneMakerGood` gives a good.
  if (model.share) {
    const byMain = new Map<string, number[]>();
    for (const s of steps) {
      const g = oneMakerGood(s.r);
      if (g === undefined) continue;
      byMain.set(g, [...(byMain.get(g) ?? []), y.get(s.j) as number]);
    }
    for (const cols of byMain.values()) if (cols.length >= 2) rows.push({ lower: -Infinity, upper: 1, entries: cols.map((c): [number, number] => [c, 1]) });
  }
  // A light step's build: its first machine on its binary, and `e` ≥ the build of its runs at the least build per run a
  // second, less that first machine.
  // The lite's step with owned machines: `e` ≥ the build of its runs beyond them at the least build per run, less its first
  // new block (on `v`, which any runs beyond them need), and with no option that can add machines its runs within them.
  for (const [j, l] of light) {
    const owned = l.owned ?? [];
    const beyond = owned.map((o): [number, number] => [o.q, -l.perRun * o.rho]);
    const fresh: Array<[number, number]> = l.v === undefined ? [] : [[l.v, -(l.fresh as number)]];
    if (l.perRun > 0) rows.push({ lower: -Infinity, upper: 0, entries: [[j, l.perRun * D], [y.get(j) as number, -l.first], [l.e, -1], ...beyond, ...fresh] });
    if (owned.length > 0 && (l.v !== undefined || !(l.perRun > 0))) {
      const within = owned.map((o): [number, number] => [o.q, -o.rho]);
      rows.push({ lower: -Infinity, upper: 0, entries: [[j, D], ...within, ...(l.v === undefined ? [] : [[l.v, -X * D] as [number, number]])] });
    }
  }

  // Make N: one binary per type a step without an owned option could add, shared by every step that can use it, at its
  // build and the step charge on one machine block; a step that runs has one of its types.
  const z = new Map<MachineId, number>();
  if (!rate) {
    const builds = new Map<MachineId, number>();
    const addable = steps.filter((s) => s.options.length > 0 && ownedPick(s.options) === undefined);
    for (const s of addable) for (const o of s.options) if (adds(o)) { builds.set(o.id, Math.max(builds.get(o.id) ?? 0, o.solveBuild)); }
    for (const id of [...builds.keys()].sort(compareMachineId)) z.set(id, column(((builds.get(id) as number) + charge) / sigma, 1, true));
    for (const s of addable) {
      const types = [...new Set(s.options.filter(adds).map((o) => o.id))];
      if (types.length > 0) rows.push({ lower: -Infinity, upper: 0, entries: [[y.get(s.j) as number, 1], ...types.map((m): [number, number] => [z.get(m) as number, -1])] });
    }
  }

  // Valid rows that hold in every whole solution worth having, where a step's binary is 1 exactly where it runs (one at 1
  // that runs nothing only costs): they bring the fixed costs of the steps a plan cannot do without into the relaxation,
  // which otherwise spreads them over runs far below one machine's. (a) A step that runs needs a machine: one of its
  // pools' new machines or an owned one it may use (not written for a step on owned machines its pool always has). (b)
  // A step that runs and takes a good the line cannot buy needs a step that supplies it (`suppliersOf`), and some
  // supplier of each demanded good runs.
  if (rate) {
    for (const s of steps) {
      const list = members.get(s.j) ?? [];
      if (list.length === 0) continue;
      const entries: Array<[number, number]> = [[y.get(s.j) as number, 1]];
      let always = false;
      for (const m of list) {
        const pool = pools.get(m.u.pool) as Pool;
        if (m.a !== undefined) entries.push([pool.n as number, -1]);
        if (m.q === undefined) continue;
        if (!model.share) entries.push([m.q, -1]);
        else if (pool.u !== undefined) entries.push([pool.u, -1]);
        else always = true;
      }
      if (!always) rows.push({ lower: -Infinity, upper: 0, entries });
    }
  }
  const supply = suppliersOf(lp);
  const rowOf = new Map(lp.goods.map((key, g) => [key, g]));
  for (const s of steps) {
    for (const [key, coefficient] of s.r.coeffs) {
      if (!(coefficient < 0)) continue;
      const from = supply[rowOf.get(key) ?? -1];
      if (from === null || from === undefined) continue;
      const others = [...from].filter((i) => i !== s.j && y.has(i)).sort((a, b) => a - b);
      rows.push({ lower: -Infinity, upper: 0, entries: [[y.get(s.j) as number, 1], ...others.map((i): [number, number] => [y.get(i) as number, -1])] });
    }
  }
  lp.rows.forEach((row, g) => {
    const from = supply[g];
    if (!(row.lower > 0) || from === null || from === undefined) return;
    rows.push({ lower: 1, upper: Infinity, entries: [...from].filter((i) => y.has(i)).sort((a, b) => a - b).map((i): [number, number] => [y.get(i) as number, 1]) });
  });

  // The cleanroom, when the group owns none and a step needs one: a step that runs needs it.
  const room = model.cleanroom;
  const clean = steps.filter((s) => s.r.needsCleanroom);
  let c: number | undefined;
  if (room !== null && room.owned === 0 && clean.length > 0) {
    c = column(room.solveBuild / sigma, 1, true);
    for (const s of clean) rows.push({ lower: -Infinity, upper: 0, entries: [[y.get(s.j) as number, 1], [c, -1]] });
  }

  // R3's derived purchases with a price (their rows wait for the start's objective, `buildMip`).
  const derived = !withDerived ? []
    : input.derived.filter((d) => (colCost[d.j] ?? 0) > 0).map((d) => ({ j: d.j, col: column(d.weight, 1, true), weight: d.weight }));

  // Add-on 17: best multi-output's source binaries, one per priced purchase column, at the source weight; the last
  // columns, so the model without them (`BuildMipInput.start`'s) is this one's first columns. Their rows wait for the
  // start's objective too (`buildMip`).
  const weight = input.sources?.weight ?? 0;
  const sources = !(weight > 0) ? []
    : (input.sources?.columns ?? []).filter((j) => (colCost[j] ?? 0) > 0).map((j) => ({ j, col: column(weight, 1, true) }));

  const layout: Layout = { sigma, charge, steps, members, light, pools, z, y, derived, sources, colCost, colUpper, integer, rows };
  if (c !== undefined) layout.c = c;
  return layout;
}

/**
 * The MIP start of the runs `x` (main columns at unit demand) and their allocation `alloc` (`allocate` with floor 0:
 * every step `x` runs at all has machines, as its binary is 1); undefined when a step's new machines are of an option
 * the MIP gives none (`cheaperToAdd`; `roundUp` itself never picks one, but machine counts a hair above a whole number).
 */
function startOf(layout: Layout, width: number, x: readonly number[], alloc: Allocation, D: number): number[] | undefined {
  const start = new Array<number>(layout.colCost.length).fill(0);
  for (let j = 0; j < width; j++) start[j] = Math.max(0, x[j] ?? 0);
  for (const [j, list] of layout.members) {
    const owned = alloc.owned.get(j);
    const fresh = alloc.fresh.get(j);
    let placed = fresh === undefined;
    for (const m of list) {
      if (m.q !== undefined) start[m.q] = owned?.get(m.u.index) ?? 0;
      if (fresh === undefined || fresh.index !== m.u.index || m.a === undefined) continue;
      start[m.a] = fresh.load;
      if (m.w !== undefined) start[m.w] = 1;
      placed = true;
    }
    if (!placed) return undefined;
  }
  for (const pool of layout.pools.values()) {
    if (pool.n !== undefined) start[pool.n] = alloc.added.get(pool.key) ?? 0;
    if (pool.u !== undefined) start[pool.u] = alloc.held.get(pool.key) ?? 0;
  }
  for (const [id, col] of layout.z) start[col] = alloc.types.has(id) ? 1 : 0;
  for (const [j, col] of layout.y) start[col] = (x[j] ?? 0) > 0 ? 1 : 0;
  for (const [j, l] of layout.light) {
    if (l.owned === undefined) {
      start[l.e] = Math.max(0, l.perRun * D * Math.max(0, x[j] ?? 0) - l.first * (start[layout.y.get(j) as number] ?? 0));
      continue;
    }
    // The lite: its owned machines as `alloc` gives them, a first new block where its runs go beyond them.
    let free = 0;
    for (const o of l.owned) {
      const n = alloc.owned.get(j)?.get(o.index) ?? 0;
      start[o.q] = n;
      free += n * o.rho;
    }
    const beyond = Math.max(0, D * Math.max(0, x[j] ?? 0) - free);
    if (l.v !== undefined) start[l.v] = beyond > TINY * D ? 1 : 0;
    const paid = l.first * (start[layout.y.get(j) as number] ?? 0) + (l.fresh ?? 0) * (l.v === undefined ? 0 : (start[l.v] as number));
    start[l.e] = Math.max(0, l.perRun * beyond - paid);
  }
  if (layout.c !== undefined) start[layout.c] = layout.steps.some((s) => s.r.needsCleanroom && (x[s.j] ?? 0) > 0) ? 1 : 0;
  for (const d of layout.derived) start[d.col] = (x[d.j] ?? 0) > 0 ? 1 : 0;
  for (const s of layout.sources) start[s.col] = (x[s.j] ?? 0) > 0 ? 1 : 0;
  return start;
}

/**
 * `start` (a whole solution of the model without source binaries: the cheapest pre-solve's, `BuildMipInput.start`) with
 * each source binary 1 where it buys, 0 elsewhere; undefined when it is no solution of that model (another length).
 */
function givenStart(layout: Layout, start: readonly number[] | undefined): number[] | undefined {
  if (start === undefined || start.length !== layout.colCost.length - layout.sources.length) return undefined;
  return [...start, ...layout.sources.map((s) => ((start[s.j] ?? 0) > 0 ? 1 : 0))];
}

/** The decision of a whole solution `x` of the MIP (rate mode), each step's columns trimmed to what its runs use. */
function decodeRate(input: BuildMipInput, layout: Layout, x: readonly number[]): BuildDecision {
  const { model } = input;
  const D = input.demandScale;
  const eps = TINY * D;
  const kept = (j: number): boolean => (x[j] ?? 0) > TINY;
  const support = new Set(layout.steps.filter((s) => kept(s.j)).map((s) => s.j));
  const machines = new Map<string, StepMachines>();
  const freshByPool = new Map<string, number>();
  const uses: Array<{ use: StepUse; pool: Pool | undefined; added?: number }> = [];
  for (const step of layout.steps) {
    if (layout.light.has(step.j)) {
      // Its machines from its runs: as many of the option whose machines cost least as they need.
      const r = (x[step.j] ?? 0) * D;
      const pick = kept(step.j) ? cheapestAdd(step, r, layout.charge) : undefined;
      if (pick !== undefined) uses.push({ use: { step, option: pick.u.o, fresh: pick.added, owned: new Map() }, pool: undefined, added: pick.added });
      continue;
    }
    const list = layout.members.get(step.j) ?? [];
    if (!kept(step.j) || list.length === 0) continue;
    // The MIP's machine columns cost nothing beside their pool's machines, so a vertex may give a step more than it
    // needs; it keeps what its runs use, owned machines first, in `roundUp`'s order (whole ones without sharing).
    let left = (x[step.j] ?? 0) * D;
    const owned = new Map<Usable, number>();
    for (const m of list.filter((v) => v.q !== undefined).sort((a, b) => byCapacity(a.u, b.u))) {
      if (!(left > eps)) break;
      const q = x[m.q as number] ?? 0;
      if (!(q > TINY)) continue;
      const rho = m.u.o.perMachine;
      const use = model.share ? Math.min(q, left / rho) : Math.min(Math.round(q), machinesFor(left / rho));
      if (!(use > 0)) continue;
      owned.set(m.u, use);
      left = Math.max(0, left - use * rho);
    }
    // New capacity: the option with some (at most one with two or more options that can add, the `w` binaries).
    let fresh: { m: Member; a: number } | undefined;
    for (const m of list) {
      const a = m.a === undefined ? 0 : (x[m.a] ?? 0);
      if (a > TINY && (fresh === undefined || a > fresh.a)) fresh = { m, a };
    }
    const load = fresh !== undefined && left > eps ? Math.min(fresh.a, left / fresh.m.u.o.perMachine) : 0;
    const option = load > 0 && fresh !== undefined ? fresh.m.u.o : ownedMain(step, owned);
    const pool = load > 0 && fresh !== undefined ? layout.pools.get(fresh.m.u.pool) : undefined;
    if (pool !== undefined) freshByPool.set(pool.key, (freshByPool.get(pool.key) ?? 0) + load);
    uses.push({ use: { step, option, fresh: load, owned }, pool });
  }
  // A pool's new machines: its count, never more than its steps' loads need (a free machine's count is otherwise loose).
  const addedOf = (key: string): number => {
    const n = layout.pools.get(key)?.n;
    return n === undefined ? 0 : Math.min(Math.round(x[n] ?? 0), machinesFor(freshByPool.get(key) ?? 0));
  };
  const capacity = new Map<string, number>();
  const holders = new Map<string, HolderUse[]>();
  for (const { use, pool, added } of uses) {
    const entry = stepMachines(model, use, added ?? (pool === undefined ? 0 : addedOf(pool.key)));
    machines.set(use.step.r.id, entry.m);
    capacity.set(use.step.r.id, entry.capacity);
    holders.set(use.step.r.id, entry.uses);
  }
  const c = layout.c;
  return {
    support, machines, pools: model.share ? poolsOf(machines, addedOf) : new Map(), capacity, uses: holders,
    cleanroom: c !== undefined && (x[c] ?? 0) >= 0.5 && cleanroomNeeded(model, layout.steps, kept),
  };
}

/** The decision of a whole solution `x` of the MIP in Make N. */
function decodeMakeN(input: BuildMipInput, layout: Layout, x: readonly number[]): BuildDecision {
  const { model } = input;
  const kept = (j: number): boolean => (x[j] ?? 0) > TINY;
  const support = new Set(layout.steps.filter((s) => kept(s.j)).map((s) => s.j));
  const machines = new Map<string, StepMachines>();
  for (const step of layout.steps) {
    if (!kept(step.j) || step.options.length === 0) continue;
    const owned = ownedPick(step.options);
    if (owned !== undefined) {
      machines.set(step.r.id, { option: owned, added: 0, newLoad: 0, ownedLoad: owned.owned });
      continue;
    }
    const choices = step.options.filter(adds);
    const added = choices.filter((o) => (x[layout.z.get(o.id) ?? -1] ?? 0) >= 0.5);
    const pick = [...(added.length > 0 ? added : choices)].sort(byBuildUp)[0];
    if (pick !== undefined) machines.set(step.r.id, { option: pick, added: 1, newLoad: 1, ownedLoad: 0 });
  }
  const c = layout.c;
  return { support, machines, pools: new Map(), cleanroom: c !== undefined && (x[c] ?? 0) >= 0.5 && cleanroomNeeded(model, layout.steps, kept) };
}

/**
 * The build-cost MIP over the main LP (main columns first, as in `MainLp`; the plan's model, `BuildMipInput` and the
 * spec's Objective). With D the demand scale, F = D × horizon (rate) or D (Make N), σ = max(s1g × F, 1) and
 * k = s1 × F / σ, it minimizes `k × columnCost` on the main columns (with s1 ≤ 1e-9: F × rawCost / σ, the raw over the
 * horizon; in rate mode a crop farm's column also pays its planting, `perRun × D / σ`: `BuildMipInput.plantings`, add-on
 * 17) plus each new machine's build and step charge (`blockCost`) / σ — so a new machine block costs
 * `stepCharge × σ` raw beside its build, or the leanest line's raw where that is more than LEAN_BASE_ABOVE × σ
 * (`scaleOf`) — within the raw cap (`rawBound`: Σ rawCost·x at most it, fix wave 3 (A)), per pool whole new machines
 * over the steps' new loads, owned machines at no build and, in rate mode, OWNED_STEP_SHARE of a block's charge each
 * (ledger 265; whole per step without sharing; with it per pool, one sharing key per owned machine), one load row per
 * step, one option for a step's new machines, Make N's one machine per type, one binary per step where it runs (with
 * the step charge × its weight as its cost only for a step on no machine the MIP counts, by hand or on another pseudo
 * machine), the cleanroom and R3's derived-purchase binaries (`M_d` = what a plan no dearer than the start can buy of
 * it), and the valid rows of `layoutOf` that tie the steps' binaries to their machines and to the steps that supply what
 * they take. `start` =
 * `roundUp(input, x1)` in the columns (every step S1 runs at all with machines); `startAt(x)` the same for other runs,
 * with its objective; `decode` reads a whole solution's decision; `prefer` gives, per step column, the option with the
 * most new capacity in `x` (the relaxation's), for `roundUp`; `exactCost` is the objective of a whole solution with its
 * light steps (`Light`) at the build and charge of the machines `decode` gives them, from which the model's own objective
 * may be off by less than a machine each; `rounded(x, prefer)` is `roundUp(input, x, prefer)` with its objective so (its
 * columns filled as a start's; Infinity for a decision that leaves a step short), so the time guard's fallback can keep
 * the cheapest of several roundings. When `roundUp(input, x1)` leaves a step short, or on an AE2 line (`model.share`)
 * makes an item good on two steps (`oneMakerGood`), which breaks the one-maker rows (add-on 12 x 17 F6), that start is
 * no plan, so its objective bounds no purchase, and nothing else does soundly (a step with no machine options and no
 * step charge has no bound of its own): the MIP, and so its relaxation, then has no derived-purchase binaries, which
 * only break ties among equally cheap plans.
 *
 * Add-on 17, best multi-output (`input.sources`; ruling S10): a binary `s_j` per source purchase column at the source
 * weight, 1 in a start where it buys; `start` is the cheaper in this objective of `roundUp(input, x1)`'s and
 * `input.start` extended with its binaries (`givenStart`), the latter alone where the former is no plan (so on an AE2
 * line the MIP still starts from cheapest's decision where S1 rounded up splits a good), `startCost` its objective;
 * `model` bounds each source by the
 * start's objective, `x_j − M_j·s_j ≤ 0` with `M_j = startCost / c_j × (1 + 1e-6) + TINY`, valid as every objective term
 * is ≥ 0 — `modelAt(cost)` the same model bounded by another start's objective (solve.ts starts from `sparseWithin`'s
 * plan rounded up when that is cheaper still); without any start (`cost` Infinity) every binary is fixed to 1, as nothing
 * bounds the purchases then. The derived-purchase binaries keep `roundUp(input, x1)`'s objective in this model, so the
 * cheapest pre-solve's solution satisfies them too. `decode` lists the source columns whose binary is 0 (`dropped`).
 */
export function buildMip(input: BuildMipInput): {
  model: LpModel; start: number[] | undefined; startCost: number; startAt(x: readonly number[]): { start: number[]; cost: number } | undefined;
  modelAt(cost: number): LpModel;
  decode(x: readonly number[]): BuildDecision; prefer(x: readonly number[]): (j: number) => number | undefined;
  exactCost(x: readonly number[]): number;
  rounded(x: readonly number[], prefer?: (j: number) => number | undefined): { decision: BuildDecision; cost: number };
} {
  const width = input.lp.rawCost.length;
  const first = allocate(input, input.x1, undefined, 0);
  // S1 rounded up is no plan where it leaves a step short or, on an AE2 line, makes an item good two ways, which breaks
  // the one-maker rows (12 x 17 F6): then it is no start and its objective bounds no purchase (doc below).
  const s1Plan = first.decision.short === undefined && !(input.model.share && twoMakers(input.lp, input.x1));
  const layout = layoutOf(input, s1Plan);
  const costOf = (start: readonly number[]): number => {
    let cost = 0;
    layout.colCost.forEach((c, col) => {
      cost += c * (start[col] ?? 0);
    });
    return cost;
  };
  const s1Start = s1Plan ? startOf(layout, width, input.x1, first, input.demandScale) : undefined;
  const s1StartCost = s1Start === undefined ? Infinity : costOf(s1Start);
  if (s1Start === undefined) {
    for (const d of layout.derived) layout.colUpper[d.col] = 0;   // no start bounds them: no binaries (doc above)
  } else {
    for (const d of layout.derived) {
      const bigM = (s1StartCost / (layout.colCost[d.j] as number)) * (1 + BIG_M_SLACK) + TINY;
      layout.rows.push({ lower: -Infinity, upper: 0, entries: [[d.j, 1], [d.col, -bigM]] });
    }
  }
  // Add-on 17 (ruling S10): the cheapest pre-solve's solution, when it is better in this objective than roundUp(x1)'s or
  // that is no plan (on an AE2 line, one that splits a good: 12 x 17 F6).
  let start = s1Start;
  let startCost = s1StartCost;
  const given = givenStart(layout, input.start);
  if (given !== undefined) {
    const cost = costOf(given);
    if (cost < startCost) {
      start = given;
      startCost = cost;
    }
  }
  const base: LpModel = {
    sense: 'min', colCost: layout.colCost, colLower: new Array<number>(layout.colCost.length).fill(0), colUpper: layout.colUpper, rows: layout.rows,
    integer: layout.integer,
  };
  const modelAt = (cost: number): LpModel => {
    if (layout.sources.length === 0) return base;
    const colLower = [...base.colLower];
    const colUpper = [...base.colUpper];
    const rows = [...base.rows];
    for (const s of layout.sources) {
      if (!Number.isFinite(cost)) {
        colLower[s.col] = 1;   // no start bounds the purchases: every source counts (doc above)
        colUpper[s.col] = 1;
        continue;
      }
      const bigM = (cost / (layout.colCost[s.j] as number)) * (1 + BIG_M_SLACK) + TINY;
      rows.push({ lower: -Infinity, upper: 0, entries: [[s.j, 1], [s.col, -bigM]] });
    }
    return { ...base, colLower, colUpper, rows };
  };
  const model = modelAt(startCost);
  const exactCost = (x: readonly number[]): number => {
    let cost = costOf(x);
    for (const [j, l] of layout.light) {
      const runs = x[j] ?? 0;
      const pick = runs > TINY ? cheapestAdd(l.step, runs * input.demandScale, layout.charge) : undefined;
      const truth = pick === undefined ? 0 : blockCost(pick.u.o, layout.charge) * pick.added;
      cost += (truth - l.first * (x[layout.y.get(j) as number] ?? 0) - (x[l.e] ?? 0)) / layout.sigma;
    }
    return cost;
  };
  return {
    model, start, startCost, modelAt,
    startAt: (x) => {
      const alloc = allocate(input, x, undefined, 0);
      const at = alloc.decision.short === undefined ? startOf(layout, width, x, alloc, input.demandScale) : undefined;
      return at === undefined ? undefined : { start: at, cost: costOf(at) };
    },
    decode: (x) => {
      const decision = input.model.mode === 'rate' ? decodeRate(input, layout, x) : decodeMakeN(input, layout, x);
      if (layout.sources.length > 0) decision.dropped = new Set(layout.sources.filter((s) => (x[s.col] ?? 0) < 0.5).map((s) => s.j));
      return decision;
    },
    exactCost,
    rounded: (x, prefer) => {
      const alloc = allocate(input, x, prefer);
      if (alloc.decision.short !== undefined) return { decision: alloc.decision, cost: Infinity };
      // Its runs as the decision keeps them (a step at most 1e-9 a unit of demand runs none), in the MIP's columns.
      const runs = x.map((v, j) => (j < input.lp.firstBuy && input.lp.recipes[j]?.kind === 'recipe' && !(v > TINY) ? 0 : v));
      const at = startOf(layout, width, runs, alloc, input.demandScale);
      return { decision: alloc.decision, cost: at === undefined ? Infinity : exactCost(at) };
    },
    prefer: (x) => (j) => {
      let best: { index: number; capacity: number } | undefined;
      for (const m of layout.members.get(j) ?? []) {
        const capacity = m.a === undefined ? 0 : m.u.o.perMachine * (x[m.a] ?? 0);
        if (capacity > TINY * input.demandScale && (best === undefined || capacity > best.capacity)) best = { index: m.u.index, capacity };
      }
      return best?.index;
    },
  };
}
