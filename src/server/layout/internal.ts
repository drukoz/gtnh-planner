// Internal routing of a line (Plan 5 Task 6; spec §3.5 never overvolt or overload a cable, §3.6 shared runs;
// gt-mechanics §3.1, §3.3, §3.6): the power head — one straight cable run per voltage tier along z, with step-down
// transformer banks between neighbouring runs — then one cable tree per feed tier from its run to the power port of
// every machine of that tier, then one GT fluid-pipe tree per fluid with a pump cover, sized to its share, on every
// face that makes the fluid (unless that face's port carries another fluid's pipe: then no pump, and a
// `fluid_port_shared` warning).
// Tiers never touch, because GT joins a cable to the block it is placed against: a cable keeps off every cell beside
// another tier's run, cable or power port and beside a machine of a lower tier, never lies in a bank column or on top
// of a bank that sends another tier, and crosses the lower runs two blocks up. So no machine receives more than
// `V[its tier]` and no two tiers can be joined by a natural click. The lowest tier is wired first, its machines next to
// the head, and each higher tier's tree goes over the trees below it, so no tier walls another's machines off; a fluid
// pipe walled in by a cable (or another pipe) climbs over it.
// A run that carries more amps than any cable of its tier is rated for is laid several times over: first the layout
// takes a cable of the same tier rated for the amps (`pickCable` prefers one), and failing that it stacks parallel runs
// of the best cable directly above the run — the amps split evenly over the runs by unit order, every machine's port
// joins one of them, and the loss and the build list count every run that is laid. `cable_amps` is left to say so only
// when neither fix fits in the line's box.
// Cables and banks are sized for the volts each machine really gets (gt-mechanics §3.1, §3.3): `V[tier]` less the
// loss from where the power enters its run — a bank, or for the supply run its far end after the hookup's allowance —
// to the machine; a bank likewise for what it takes from the run above. Every network keeps off the cells other
// networks connect to (their ports and tail roots), so one network never takes another's cell. All routes use the
// deterministic A* router (Task 2); every order and tie-break is fixed.

import { tierName, V } from '../../shared/gt/tiers.ts';
import type { StuffKey } from '../../shared/keys.ts';
import { fmtInt, fmtRate, joinNames } from '../../shared/layout/format.ts';
import { DIRS, OPPOSITE, posKey, step, type Vec3 } from '../../shared/layout/geometry.ts';
import { FACES } from '../../shared/types/assets.ts';
import type { Machine, Pack } from '../../shared/types/pack.ts';
import type { Plan, PlanWarning } from '../../shared/types/plan.ts';
import type { TierLoss } from '../../shared/types/layout.ts';
import { handRunSurroundings, placedStepIds, unitSteps, type HostCover, type LocalBlock, type Placement, type PlacedUnit } from './arrange.ts';
import { growTree, linkBits, type PathBounds, type PathOptions, type TreeResult } from './path.ts';
import { coverRateWarning, lowerLossCable, machineRef, pickCable, pickFluidPipe, pickPump, pickTransformer, type Parts } from './parts.ts';
import { bankLossEUt, deliveredVolts, LOSS_WARN_FRACTION, tierGroups, transformerStages, type Stage, type Stages } from './power.ts';

// ---- Types ----

export interface FluidNet {
  key: StuffKey; name: string; litresPerSecond: number; producers: Vec3[]; consumers: Vec3[]; atTail: boolean;
  faces: Array<{ pos: Vec3; side: number; stepId: string; rate: number /* L/s this face must move */ }>;
}

export interface InternalInput {
  pack: Pack; parts: Parts; placement: Placement; occupied: readonly LocalBlock[]; stages: Stages | null; fluids: readonly FluidNet[]; tailFluidY: number;
  groupTier: number /* plan.tier: the highest cover tier the group can build */;
  /** Volts the supply run's packets may already have lost before they reach it (the power hookup's allowance); default 0. */
  supplyLossVolts?: number;
  /**
   * Design D (2026-10-27 line-loss design): stand each step-down bank beside the machines it feeds — one transformer at
   * the middle of that tier's machine columns, above the spine's row, the higher tier's run extended along the line to
   * reach it and the lower tier's run dropping to the lane beside its machines — instead of only in the head. The head
   * keeps its bank; this is the second place power steps down, so the lossy low tier runs a short way. Ignored when the
   * line has no bank to move (no stages, or more than one stage: two banks on one spine row would touch). Default false,
   * which lays exactly the line laid before.
   */
  banksBesideMachines?: boolean;
}

export interface InternalResult {
  /** Sorted by x, then y, then z. */
  blocks: LocalBlock[];
  /** Pump covers, for the producing machines (Task 11 attaches them). */
  covers: HostCover[];
  /**
   * Cells of the line's supply-tier cable a power hookup may land on: every supply-tier cable cell — the run or
   * its tree — that lies on the line's outer boundary (`x = 0`, `x = w - 1`, `z = 0`, `z = l - 1` or `y = h - 1`
   * of `placement.size`), sorted by x, y, z. `SupplyLoss.consumers[].blocks` is indexed by this list.
   */
  supplyRun: Vec3[];
  /**
   * Tier descending. `cells` the cable cells the layout lays — every run, the feeders and the trees, which the blocks
   * already price; `runs` the parallel runs laid for the amps.
   */
  cables: Array<{ tier: number; cable: Machine; cells: number; runs: number }>;
  fluidPipes: Array<{ key: StuffKey; name: string; pipe: Machine; cells: number }>;
  warnings: PlanWarning[];
  /**
   * `input.stages` with the amps and transformer counts the line really needs once every machine and bank is sized for
   * the volts it gets; the same tiers and banks. Null without `input.stages`.
   */
  stages: Stages | null;
  /**
   * EU/t the line's lower runs and their trees lose: every amp a machine or bank draws times the volts it loses inside
   * the line. The supply run's share is `supplyRunLoss(supply, landing)` once the hookup's landing cell in `supplyRun` is known.
   */
  lossEUt: number;
  /**
   * What each wired tier of the line's own wiring loses (RUK-116, design G2), tier descending. The supply run is not in
   * it: its loss depends on where the hookup lands, so `supplyRunLoss` returns its `TierLoss` with the landing cell.
   */
  tiers: TierLoss[];
  /** The supply run's consumers, for `supplyRunLoss`; null without stages or a cable for the supply tier. */
  supply: SupplyLoss | null;
  /**
   * Local cells a supply-tier cable from outside the line must not touch: the other tiers' cables, the transformers and
   * the power inputs of machines below the supply tier. Sorted by x, y, z.
   */
  keepAway: Vec3[];
}

// ---- Small helpers ----

const DOWN = 0, WEST = 4, EAST = 5;
/** Sizing rounds at most: the amps only grow, so they settle; this only bounds a pathological pack. */
const MAX_SIZING_ROUNDS = 8;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePos(a: Vec3, b: Vec3): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Each position once, sorted by x, y, z. */
function uniquePositions(ps: readonly Vec3[]): Vec3[] {
  const byKey = new Map<string, Vec3>();
  for (const p of ps) if (!byKey.has(posKey(p))) byKey.set(posKey(p), [...p]);
  return [...byKey.values()].sort(comparePos);
}

/**
 * True when `p` lies on a side face of a line of `size`: an end column or a side row. Not the top layer: a hookup comes
 * in from beside the line, never over it, so a cell on top of the line's middle is no landing cell, and a guide to one
 * would have to cross the line (RUK-121).
 */
function onBoundary(p: Vec3, size: Vec3): boolean {
  const [w, , l] = size;
  return p[0] === 0 || p[0] === w - 1 || p[2] === 0 || p[2] === l - 1;
}

function voltsOf(tier: number): number {
  const v = V[tier];
  if (v === undefined) throw new RangeError(`tier must be an integer from 0 to ${V.length - 1}, got ${tier}`);
  return v;
}

/** Warnings in the order first raised, each code + step + text once. */
class WarningList {
  readonly list: PlanWarning[] = [];
  private readonly seen = new Set<string>();

  add(w: PlanWarning): void {
    const key = `${w.code}\n${w.stepId ?? ''}\n${w.text}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push(w);
  }
}

// ---- Head geometry ----

/** Columns of the power head: the supply run, then one bank column and one run per transformer stage. */
export function headWidthFor(stages: Stages | null): number {
  return stages === null ? 1 : 1 + 2 * stages.stages.length;
}

/**
 * The x of the cable run of `tier`: the supply run at the head's first column `headX` (0: the head at the line's west
 * end), each lower tier two columns further on.
 */
export function runX(supplyTier: number, tier: number, headX = 0): number {
  return headX + 2 * (supplyTier - tier);
}

// ---- Fluid nets ----

/** The port of `u` for fluid `key`: a multiblock has one per hatch, in `keys` order; a singleblock one for all. */
function fluidPortOf<T>(u: PlacedUnit, keys: readonly StuffKey[], ports: readonly T[], key: StuffKey): T | null {
  const i = keys.indexOf(key);
  if (i === -1) return null;
  return (u.multiblock ? ports[i] : ports[0]) ?? null;
}

/**
 * One net per fluid any placed unit takes or makes, sorted by key. A net is `atTail` when the fluid also enters or
 * leaves the line (a flow from `raw`, to `out`/`sink`, or touching a step with no placed unit or one run by hand,
 * whose goods you carry: architecture §11 entry 48); every step of a shared machine is placed (`placedStepIds`). Each
 * producing face must move the outgoing flows of the fluid of the steps its machine runs (`unitSteps`: a sharing pool's
 * all, plan 12) split evenly over the machines, the `count` of its first step.
 */
export function fluidNets(pack: Pack, plan: Plan, placement: Placement): FluidNet[] {
  const placed = placedStepIds(placement);
  const counts = new Map(plan.steps.map((s) => [s.id, s.count]));
  const keys = new Set<StuffKey>();
  for (const u of placement.units) for (const key of [...u.io.fluidIn, ...u.io.fluidOut]) keys.add(key);
  return [...keys].sort(compareText).map((key): FluidNet => {
    const flows = plan.flows.filter((f) => f.key === key);
    const unitRate = (u: PlacedUnit) => {
      const steps = unitSteps(u);
      return flows.reduce((sum, f) => (steps.includes(f.from) ? sum + f.perSecond : sum), 0) / Math.max(1, counts.get(u.stepId) ?? 1);
    };
    const producers: Vec3[] = [];
    const consumers: Vec3[] = [];
    const faces: FluidNet['faces'] = [];
    for (const u of placement.units) {
      const out = fluidPortOf(u, u.io.fluidOut, u.ports.fluidOut, key);
      if (out !== null) producers.push(out);
      const into = fluidPortOf(u, u.io.fluidIn, u.ports.fluidIn, key);
      if (into !== null) consumers.push(into);
      const face = fluidPortOf(u, u.io.fluidOut, u.ports.fluidFaces, key);
      if (face !== null) faces.push({ pos: [...face.pos], side: face.side, stepId: u.stepId, rate: unitRate(u) });
    }
    faces.sort((a, b) => comparePos(a.pos, b.pos) || a.side - b.side);
    return {
      key, name: plan.names?.[key] ?? pack.nameOf(key), litresPerSecond: flows.reduce((sum, f) => sum + f.perSecond, 0),
      producers: uniquePositions(producers), consumers: uniquePositions(consumers),
      atTail: flows.some((f) => !placed.has(f.from) || !placed.has(f.to)), faces,
    };
  });
}

// ---- Routing ----

/**
 * A cable run of the head, at column `x`; `rated`: the pack has a cable for its volts (else it is never laid).
 * `stack` are the parallel runs the amps need beyond the one at the floor: each is the main chain lifted one cell per
 * entry, so run `k` stands directly on run `k − 1` (cables of one tier join what touches them), only as far as the
 * cells fit in the line's box and touch no lower tier's power port. `feeders` (design D) are extra chains of the same
 * tier: each starts on a cell the run already holds (so the tier's graph joins it) and runs the higher tier's run
 * along the line to a bank standing beside its machines, or drops that bank's power down to the lane beside them.
 * The first cell of a chain is laid with the run, never twice.
 */
interface Run { tier: number; x: number; cells: Vec3[]; stack: Vec3[][]; feeders: Vec3[][]; rated: boolean }
/**
 * The step-down bank of `stage`, between the runs of its two tiers, facing `facing`: its front (the higher tier) and
 * back (the lower one) are the cells either side of each transformer. At the head (`at` null) it is the column of
 * transformers on the floor at `x`, as many rows as the amps need. A bank standing beside the machines it feeds
 * (design D, `at` set) is one transformer above the spine's row, fed along that row one block over the line.
 */
interface Bank { stage: number; fromTier: number; toTier: number; x: number; facing: number; at: Vec3 | null }
interface Port { pos: Vec3; unit: PlacedUnit }
/** One feed tier's tree from one of its runs (0 = the run on the floor) to the power ports wired to it. */
interface Tree { tier: number; run: number; cells: Vec3[]; links: Array<[Vec3, Vec3]>; ports: Port[]; unreached: ReadonlySet<string> }

/** The cells the routing builds on, the blocks and links laid so far, and the warnings. */
class Grid {
  readonly blocks: LocalBlock[] = [];
  readonly links: Array<[Vec3, Vec3]> = [];
  readonly warnings = new WarningList();
  private readonly taken = new Set<string>();

  constructor(input: InternalInput) {
    for (const b of input.placement.blocks) this.taken.add(posKey(b.pos));
    for (const b of input.occupied) this.taken.add(posKey(b.pos));
    for (const p of input.placement.reserved) this.taken.add(posKey(p));
    // nothing of the line touches a unit run by hand: no cable or pipe on a cell beside it
    for (const p of handRunSurroundings(input.placement)) this.taken.add(posKey(p));
  }

  isTaken(p: Vec3): boolean {
    return this.taken.has(posKey(p));
  }

  take(p: Vec3): void {
    this.taken.add(posKey(p));
  }

  /** Lays a block of `m` (role `cable`, `transformer` or `pipe`) and takes its cell. */
  lay(pos: Vec3, m: Machine, role: 'cable' | 'transformer' | 'pipe', label: string, facing?: number): void {
    this.blocks.push({ pos: [...pos], block: machineRef(m), role, ...(facing === undefined ? {} : { facing }), label, item: m.itemKey });
    this.take(pos);
  }

  /** The blocks sorted by x, y, z, each with the connection bits of its links. */
  finish(): LocalBlock[] {
    const bits = linkBits(this.links);
    return this.blocks
      .map((b): LocalBlock => {
        const connections = bits.get(posKey(b.pos));
        return connections === undefined ? b : { ...b, connections };
      })
      .sort((a, b) => comparePos(a.pos, b.pos));
  }
}

/**
 * The runs (supply first, then each stage's lower tier, each across the whole length) and the bank columns between
 * them, on the head's columns at `placement.headX`. At the line's west end (`headX` 0) each run lies on the floor, as
 * it always has. In the middle of the line (`placeUnits` with `westUnits`) the head crosses the line's spine, so each
 * run skips the spine's row on the floor and bridges it with three cells one above (below the spine row, above it,
 * and above the spine cell): a tier's cable runs unbroken along z, while the spine's row stays free for the logistics
 * spine (`placeUnits`'s rows and the modes' spines).
 */
function planHead(input: InternalInput, stages: Stages, grid: Grid, beside = false): { runs: Run[]; banks: Bank[]; headX: number } {
  const { pack, placement } = input;
  const length = placement.size[2], spineZ = placement.spineZ, height = placement.size[1];
  const supply = stages.supplyTier;
  const headX = placement.headX;
  const runs = [supply, ...stages.stages.map((s) => s.toTier)].map((tier): Run => {
    const x = runX(supply, tier, headX);
    const cells: Vec3[] = [];
    if (headX === 0) for (let z = 0; z < length; z++) cells.push([x, 0, z]);
    else {
      for (let z = 0; z < spineZ; z++) cells.push([x, 0, z]);
      cells.push([x, 1, spineZ - 1], [x, 1, spineZ], [x, 1, spineZ + 1]);
      for (let z = spineZ + 1; z < length; z++) cells.push([x, 0, z]);
    }
    for (const c of cells) grid.take(c);
    // A run carrying more amps than any cable of its tier is rated for (and no cable of the tier carries them: that is
    // `pickCable`'s order) is laid in parallel runs: the chain lifted one cell per run, each standing on the one below
    // and touching it (same-tier cables join), as many as the amps ask for and the line's box and the free cells allow.
    // A stack cell never touches a lower tier's power port, so a tier never feeds another; the trees grow around the
    // stack later. What does not fit is left to the `cable_amps` warning.
    const amps = tier === supply ? stages.supplyAmps : stages.stages.find((s) => s.toTier === tier)?.ampsOut ?? 0;
    const want = pickCable(pack, { volts: voltsOf(tier), amps })?.runs ?? 1;
    const lowPorts = new Set(placement.units
      .filter((u) => u.electric && u.ports.power !== null && Math.min(u.tier, supply) < tier)
      .map((u) => posKey(u.ports.power!)));
    const stack: Vec3[][] = [];
    for (let k = 1; k < want; k++) {
      const chain = cells.map(([cx, cy, cz]): Vec3 => [cx, cy + k, cz]);
      if (!chain.every((c) => c[1] <= height && !grid.isTaken(c) && !DIRS.some((_, s) => lowPorts.has(posKey(step(c, s)))))) break;
      stack.push(chain);
    }
    for (const c of stack.flat()) grid.take(c);
    return { tier, x, cells, stack, feeders: [], rated: pickCable(pack, { volts: voltsOf(tier), amps: 1 }) !== null };
  });
  const banks = stages.stages.map((s, stage): Bank => ({ stage, fromTier: s.fromTier, toTier: s.toTier, x: runX(supply, s.toTier, headX) - 1, facing: WEST, at: null }));
  const head = { runs, banks, headX };
  // design D: one bank of each stage beside the machines it feeds, when the line has room for it
  if (beside) for (const site of besideBanks(input, stages, head, grid)) {
    runs.find((r) => r.tier === site.bank.fromTier)!.feeders.push(site.feeder);
    for (const chain of site.drops) runs.find((r) => r.tier === site.bank.toTier)!.feeders.push(chain);
    banks.push(site.bank);
  }
  return head;
}

/** The cable cell on the high side (the front) of a bank facing `facing`, for a transformer standing at `pos`. */
function bankIn(facing: number, pos: Vec3): Vec3 {
  return step(pos, facing);
}

/** The cable cell on the low side (the back) of a bank facing `facing`, for a transformer standing at `pos`. */
function bankOut(facing: number, pos: Vec3): Vec3 {
  return step(pos, OPPOSITE[facing]!);
}

/** Every cable cell of `run`: its head column, its parallel runs and its feeders. */
function runCells(run: Run): Vec3[] {
  return [...run.cells, ...run.stack.flat(), ...run.feeders.flat()];
}

/** The transformer cells of `bank`: the head bank's rows on the floor, the one transformer of a bank beside the machines. */
function bankPositions(bank: Bank, rows: { first: number; placed: number }): Vec3[] {
  return bank.at !== null ? [bank.at] : Array.from({ length: rows.placed }, (_, j): Vec3 => [bank.x, 0, rows.first + j]);
}

/** The row a bank beside the machines and its feeder run stand above the line's floor: clear of every run and bridge. */
const BANK_CLEAR = 2;

/**
 * Where the step-down bank of the line's one stage stands beside the machines it feeds (design D): in the machine column
 * nearest the middle of that tier's machines on the side of the head that holds at least as many of them, with the
 * transformer above the spine's row (the one row of the line no machine, port or lane cable reaches), the higher tier's
 * run extended along that row to the transformer's front, and the lower tier's run dropping from its back — one chain
 * per lane of machines, each along the bank's row to the lane, along the lane to the far end of the line and down there,
 * where the tier's tree runs back along the lane to the machines beside it. Every new cell must be free, lie in the
 * line's box and touch no run, bank, machine cell, port or reserved air cell of a tier other than its own, so a bank
 * never stands where a machine, port or air cell needs the cell, no two tiers touch, and a drop never stands in a lane,
 * where it would cut the machines past it off from power. No site at all when the tier has no machine on the floor, the
 * head has no side with machines, a lane's far end is walled in by machines, or no column of the tier is free — the line
 * then keeps its bank in its head.
 */
function besideBanks(input: InternalInput, stages: Stages, head: { runs: readonly Run[]; banks: readonly Bank[]; headX: number },
  grid: Grid): Array<{ bank: Bank; feeder: Vec3[]; drops: Vec3[][] }> {
  const { placement } = input;
  const [spanX, , spanZ] = placement.size;      // the line's length along x, its width along z
  const stage = stages.stages[0];
  // a line with two stages would have to stack its banks on the one row above the spine, where the higher bank's low
  // side would touch the lower bank's high side
  if (stages.stages.length !== 1 || stage === undefined) return [];
  const supply = stages.supplyTier;
  const spineZ = placement.spineZ;
  // the supply run's own cell on the spine's row: on the floor at the west end, one up where the head bridges the spine
  const anchorY = placement.headX === 0 ? 0 : 1;
  // two rows clear of the supply run's own cell: clear of the runs and of the bridge cells they cross the spine on
  // (a parallel run of the supply is on its own cells, which the feeder may share and the checks below keep off)
  const bankY = anchorY + BANK_CLEAR;
  const fed = placement.units.filter((u) => u.electric && u.ports.power !== null && u.ports.power[1] === 0 && Math.min(u.tier, supply) === stage.toTier);
  const ports = fed.map((u) => u.ports.power!);
  if (ports.length === 0) return [];
  const last = head.headX + headWidthFor(stages) - 1;
  // the lanes a bank can feed, the lane with more of the tier's machine columns first, the north lane on a tie
  const lanes = [...new Set(ports.map((p) => p[2]))]
    .map((z): { z: number; cols: number[] } => ({ z, cols: [...new Set(ports.filter((p) => p[2] === z).map((p) => p[0]))].sort((a, b) => a - b) }))
    .sort((a, b) => b.cols.length - a.cols.length || a.z - b.z);
  const push = (chain: Vec3[], p: Vec3): void => {
    if (chain.length === 0 || posKey(chain[chain.length - 1]!) !== posKey(p)) chain.push(p);
  };
  // every bank of the line: the head's, then each bank chosen below (a later bank keeps off the cells of the earlier one)
  const banks: Bank[] = [...head.banks];
  // the cells a cable may not stand on: every head-bank column (the transformers and the cell above each, which a cable
  // would join), and a bank beside the machines with every face but its front and back
  const standOff = (): Set<string> => {
    const off = new Set<string>();
    for (const b of banks) {
      if (b.at === null) {
        for (let z = 0; z < spanZ; z++) { off.add(posKey([b.x, 0, z])); off.add(posKey([b.x, 1, z])); }
        continue;
      }
      off.add(posKey(b.at));
      for (let s = 0; s < 6; s++) {
        const n = step(b.at, s);
        if (posKey(n) === posKey(bankIn(b.facing, b.at)) || posKey(n) === posKey(bankOut(b.facing, b.at))) continue;
        off.add(posKey(n));
      }
    }
    return off;
  };
  // the cells no new cable of `tier` may touch: every run of another tier (its column, its bridge and its feeders,
  // `extra` first) and every transformer standing beside the machines (a transformer joins what touches it)
  const offTier = (tier: number, extra: readonly Vec3[] = []): Set<string> => {
    const off = new Set<string>(extra.map(posKey));
    for (const r of head.runs) if (r.tier !== tier) for (const c of runCells(r)) off.add(posKey(c));
    for (const b of banks) if (b.at !== null) off.add(posKey(b.at));
    return off;
  };
  // the columns of the tier's machines on either side of the head: the bank feeds every lane of its tier from the one
  // transformer, so the site is chosen from all of them together
  const cols = [...new Set(ports.map((p) => p[0]))].sort((a, b) => a - b);
  // the side of the head with at least as many of them, the bank facing the head so its front is fed
  const east = cols.filter((x) => x > last);
  const west = cols.filter((x) => x < head.headX);
  if (east.length === 0 && west.length === 0) return [];
  const side = east.length >= west.length ? east : west;
  const facing = east.length >= west.length ? WEST : EAST;
  const dir = facing === WEST ? 1 : -1;
  // the middle of the columns the bank can feed, which is where a bank of them saves the most
  const middle = (side[0]! + side[side.length - 1]!) / 2;
  // the machine column nearest that middle, the smaller x on a tie
  const candidates = [...side].sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b);
  const stand = standOff();
  const offHigh = offTier(stage.fromTier);
  const offLow = offTier(stage.toTier);
  // the cells the feeder's own tier already holds (its run and parallel runs): cells the feeder may share
  const feederRun = head.runs.find((r) => r.tier === stage.fromTier);
  const ownHigh = new Set((feederRun === undefined ? [] : runCells(feederRun)).map(posKey));
  const ok = (p: Vec3, off: ReadonlySet<string>): boolean =>
    p[0] >= 0 && p[0] < spanX && p[2] >= 0 && p[2] < spanZ && p[1] >= 0 && p[1] <= bankY
    && !grid.isTaken(p) && !stand.has(posKey(p)) && !DIRS.some((_, s) => off.has(posKey(step(p, s))));
  // a chain's first cell is one the head already holds (the run's own cell, or the bank's back): laid with it, and
  // touching its own tier by design. A feeder may also run along cells its own tier's run already holds (a parallel
  // run of it): same-tier cables join, so the feeder climbs the stack and is laid with it.
  const clear = (chain: Vec3[], off: ReadonlySet<string>, own?: ReadonlySet<string>): boolean =>
    chain.slice(1).every((p) => ok(p, off) || (own !== undefined && own.has(posKey(p))));
  const sites: Array<{ bank: Bank; feeder: Vec3[]; drops: Vec3[][] }> = [];
  for (const dx of candidates) {
    const at: Vec3 = [dx - dir, bankY, spineZ];
    const front = bankIn(facing, at), back = bankOut(facing, at);
    if (dir > 0 ? at[0] < last + 1 : at[0] > head.headX - 1) continue;           // the bank stands beside the machines, not in the head
    if (grid.isTaken(back)) continue;                                            // the bank's back feeds the lane, not a machine
    const feeder: Vec3[] = [[head.headX, anchorY, spineZ]];
    for (let k = anchorY + 1; k <= bankY; k++) push(feeder, [head.headX, k, spineZ]);
    for (let x = head.headX + dir; dir > 0 ? x <= front[0] : x >= front[0]; x += dir) push(feeder, [x, bankY, spineZ]);
    if (!clear(feeder, offHigh, ownHigh)) continue;
    // the transformer's own front and back: the two cables it joins are its feeder and its drop, not a tier it touches
    const atOff = new Set([...offHigh, ...offLow]);
    atOff.delete(posKey(front)); atOff.delete(posKey(back));
    if (!ok(at, atOff)) continue;
    // the drop: one chain per lane, each on the bank's own row (the row clear of every run, of the machines and of the
    // logistics laid under them) across to the lane, along it to the far end of the line and down there, where the
    // tier's tree runs back along the lane to the machines beside it. A drop never stands in a lane, where it would cut
    // the machines past it off from power.
    const drops: Vec3[][] = [];
    let built = true;
    for (const lane of lanes) {
      let landX = -1;
      for (let x = dir > 0 ? spanX - 1 : 0; dir > 0 ? x > dx : x < dx; x -= dir) {
        if (!grid.isTaken([x, 0, lane.z])) { landX = x; break; }
      }
      if (landX < 0) { built = false; break; }                                   // the lane's far end is walled in by machines
      const chain: Vec3[] = [back];
      const stepZ = lane.z < spineZ ? -1 : 1;
      for (let z = spineZ; z !== lane.z; z += stepZ) push(chain, [dx, bankY, z + stepZ]);
      for (let x = dx; x !== landX; x += dir) push(chain, [x, bankY, lane.z]);
      push(chain, [landX, bankY, lane.z]);
      for (let k = bankY - 1; k >= 0; k--) push(chain, [landX, k, lane.z]);
      if (!clear(chain, offTier(stage.toTier, feeder))) { built = false; break; }
      drops.push(chain);
    }
    if (!built) continue;
    for (const c of [...feeder.slice(1), at, ...drops.flat()]) grid.take(c);      // the line keeps off these cells
    const bank: Bank = { stage: 0, fromTier: stage.fromTier, toTier: stage.toTier, x: at[0], facing, at };
    banks.push(bank);
    sites.push({ bank, feeder, drops });
    break;
  }
  return sites;
}

/** The cell a unit's power reaches it through: the machine (singleblock) or its energy hatch, behind the power port. */
function powerCell(u: PlacedUnit): Vec3 | null {
  return u.ports.power === null ? null : step(u.ports.power, u.facing);
}

/** `power_tier_low`, one per unit tier above the supply tier (highest first), naming the machines of that tier. */
function warnUnderVoltage(units: readonly PlacedUnit[], supply: number, warnings: WarningList): void {
  const tiers = [...new Set(units.filter((u) => u.tier > supply).map((u) => u.tier))].sort((a, b) => b - a);
  for (const tier of tiers) {
    const atTier = units.filter((u) => u.tier === tier);
    const names = [...new Set(atTier.map((u) => u.name))];
    warnings.add({ code: 'power_tier_low', stepId: atTier[0]!.stepId,
      text: `${joinNames(names)} ${names.length === 1 ? 'needs' : 'need'} ${tierName(tier)} power but the line gets ${tierName(supply)}: `
        + `it will run short — add a step-up transformer or a generator at ${tierName(tier)}` });
  }
}

/**
 * One cable tree per feed tier, lowest first: from the tier's run to the power port of every electric unit fed at that
 * tier (`min(unit tier, supply)`). The lowest tier's machines stand next to the head (`placeUnits` places them so, given
 * the supply tier), and each higher tier's tree, grown after the trees below it, goes over them to its machines further
 * along. Its cells keep off `keepOff`, the bank columns, the ports of other feed tiers and the cells on top of a bank
 * that sends another tier, and never touch another tier's run, tree or port or a machine of a lower tier; the box
 * reaches H + 1 high, so a tree crosses a lower run two blocks up, and two blocks higher for every run past the second,
 * so it can also pass over the lower tiers' crossings. A head in the middle of the line (`placement.headX` > 0) is
 * crossed by the trees of the units west of it: there the box is two blocks taller still (every run past the first),
 * each tier keeps to a lane of its own (`laneFloorY`), and a tree keeps off the rim of a higher tier's port. The cells
 * are taken but not yet laid: the cables are chosen once the trees give the lengths. Units that cannot be reached (or
 * whose tier has no run) get `route_failed`.
 */
function growTrees(input: InternalInput, stages: Stages, head: { runs: readonly Run[]; banks: readonly Bank[] }, keepOff: ReadonlySet<string>,
  grid: Grid, warnings: WarningList): Tree[] {
  const { placement } = input;
  const [w, h, l] = placement.size;
  const supply = stages.supplyTier;
  const electric = placement.units.filter((u) => u.electric);
  const portsByTier = new Map<number, Port[]>();
  const portTier = new Map<string, number>();
  for (const u of electric) {
    if (u.ports.power === null) continue;                                              // Task 5 warned hatch_cells_short
    const tier = Math.min(u.tier, supply);
    const list = portsByTier.get(tier) ?? [];
    list.push({ pos: u.ports.power, unit: u });
    portsByTier.set(tier, list);
    portTier.set(posKey(u.ports.power), tier);
  }
  const bankCells = new Set<string>();
  const onBank = new Map<string, number>();                                            // the cell on top of a bank → the tier it sends
  for (const b of head.banks) {
    if (b.at === null) {
      for (let z = 0; z < l; z++) {
        bankCells.add(posKey([b.x, 0, z]));
        onBank.set(posKey([b.x, 1, z]), b.toTier);
      }
      continue;
    }
    // a bank beside the machines: no cable of any tier lies on it or on a cell beside it (a transformer sends power out
    // of every face but its front), where the runs it feeds already stand included
    bankCells.add(posKey(b.at));
    for (let s = 0; s < 6; s++) {
      const n = step(b.at, s);
      if (posKey(n) === posKey(bankIn(b.facing, b.at)) || posKey(n) === posKey(bankOut(b.facing, b.at))) continue;
      bankCells.add(posKey(n));
    }
  }
  // a head in the middle of the line is crossed by the trees west of it (RUK-121); one at the west end keeps the old search
  const crossing = placement.headX > 0;
  // the box grows over the tallest parallel runs: a tree crossing the head climbs over a run's whole stack
  const maxStack = head.runs.reduce((m, r) => Math.max(m, r.stack.length), 0);
  const bounds: PathBounds = { min: [0, 0, 0], max: [w - 1, h + 1 + 2 * Math.max(0, head.runs.length - (crossing ? 1 : 2)) + maxStack, l - 1] };
  const unwired = (unit: PlacedUnit) => {
    warnings.add({ code: 'route_failed', stepId: unit.stepId, text: `Could not wire ${unit.name} inside the line — connect it by hand` });
  };
  const trees: Tree[] = [];
  // lowest first (the runs are listed supply first): a higher tier's tree grown first could wall a lower tier's machines off
  for (const [lane, run] of [...head.runs].sort((a, b) => a.tier - b.tier).entries()) {
    if (!run.rated) continue;                                                          // its machines are reported below
    const ports = portsByTier.get(run.tier) ?? [];
    portsByTier.delete(run.tier);
    // a lane sits above the tops of the lower tiers' parallel runs, not just their floor runs: a tree crossing the head
    // climbs over a whole stack
    const stackBelow = head.runs.reduce((m, r) => (r.tier < run.tier ? Math.max(m, r.stack.length) : m), 0);
    // the cells this tier's cables must not touch
    const avoid = new Set<string>();
    // a grown tree's cells: a cable must not touch another tier's cable, and the trees keep to their own y-plane
    // (each tier one plane higher, with a free plane between) so they stack over each other without touching
    for (const r of head.runs) if (r.rated && r.tier !== run.tier) for (const c of runCells(r)) avoid.add(posKey(c));
    for (const t of trees) for (const c of t.cells) avoid.add(posKey(c));
    const portKeys = new Set(portTier.keys());
    for (const [key, tier] of portTier) {
      if (tier === run.tier) continue;
      avoid.add(key);
      if (crossing && tier > run.tier) {
        // a cable beside a higher tier's port rims it in for the tree that must feed it later: keep off the rim,
        // except cells that touch a port (a cable beside those cannot wall the port in any further)
        const [px, py, pz] = key.split(',').map(Number) as [number, number, number];
        for (let side = 0; side < 6; side++) {
          const r = step([px, py, pz], side);
          if (DIRS.some((_, s2) => { const nk = posKey(step(r, s2)); return nk !== key && portKeys.has(nk); })) continue;
          avoid.add(posKey(r));
        }
      }
    }
    for (const u of electric) {
      const cell = u.tier < run.tier ? powerCell(u) : null;
      if (cell !== null) avoid.add(posKey(cell));
    }
    const opts: PathOptions = {
      bounds,
      // a z leg running along the lanes (y >= 2) walls the lane above off from the taller trees to come, so price it
      // above a climb to the lane's own height: 2x the vertical move it replaces; z legs below this tier's own plane
      // (2 + 2 per tier below it, with a free plane between) cost more still, so each tier lanes on its own plane
      ...(crossing ? { laneWallCost: 4, laneFloorY: 2 + 2 * lane + stackBelow, midPlaneCost: 16 } : {}),
      passable: (p) => {
        const key = posKey(p);
        const tier = portTier.get(key);
        if (grid.isTaken(p) || keepOff.has(key) || bankCells.has(key) || (tier !== undefined && tier !== run.tier)) return false;
        const sends = onBank.get(key);
        if (sends !== undefined && sends !== run.tier) return false;
        return !DIRS.some((_, side) => avoid.has(posKey(step(p, side))));
      },
    };
    // The machines split over the run and its parallel runs by unit order — the 1st, (1+n)th, … to the run on the
    // floor, the 2nd to the run above it — so the amps split evenly and every port joins a run of its tier. Each
    // tree grows from the tier's whole network (the runs touch; one tier is one network) to its group's ports; with
    // a single run that is exactly the tree the layout has always grown.
    const roots = runCells(run);
    const groups: Port[][] = Array.from({ length: run.stack.length + 1 }, () => []);
    ports.forEach((p, i) => { groups[i % groups.length]!.push(p); });
    for (const [k, group0] of groups.entries()) {
      const group = group0.sort((a, b) => comparePos(a.pos, b.pos));
      const tree = group.length === 0 ? { cells: [], links: [], unreached: [] as Vec3[] }
        : growTree(roots, group.map((p) => p.pos), opts);
      for (const c of tree.cells) grid.take(c);
      const unreached = new Set(tree.unreached.map(posKey));
      for (const { pos, unit } of group) if (unreached.has(posKey(pos))) unwired(unit);
      trees.push({ tier: run.tier, run: k, cells: tree.cells, links: tree.links, ports: group, unreached });
    }
  }
  // a feed tier without a laid run (no cable for it, or no run because its machines draw nothing) is never wired
  // from another tier's run
  for (const ports of portsByTier.values()) for (const { unit } of ports) unwired(unit);
  return trees;
}

/**
 * The rows a bank of `count` transformers takes. At the line's west end (`crossing` false): centred on the spine, moved
 * back inside the line when uneven, as it always has. In the middle of the line (`crossing`, RUK-121) the spine's row is
 * left free for the line's spine: the side with more room, from the row next to the spine outward, the west side on a
 * tie; as many rows as fit on it.
 */
function bankRows(count: number, length: number, spineZ: number, crossing: boolean): { first: number; placed: number } {
  if (!crossing) {
    const placed = Math.min(count, length);
    return { first: Math.min(Math.max(spineZ - Math.floor(placed / 2), 0), length - placed), placed };
  }
  const below = spineZ, above = length - 1 - spineZ;
  const placed = Math.min(count, Math.max(below, above));
  if (placed <= 0) return { first: 0, placed: 0 };
  const east = placed > below || (above > below && placed <= above);
  return east ? { first: spineZ + 1, placed } : { first: spineZ - placed, placed };
}

/** Breadth-first edge counts over one tier's linked cable cells from `source`. */
function edgesFrom(adjacent: ReadonlyMap<string, readonly string[]>, source: Vec3): Map<string, number> {
  const start = posKey(source);
  const seen = new Map<string, number>([[start, 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i]!;
    const d = seen.get(key)!;
    for (const next of adjacent.get(key) ?? []) {
      if (seen.has(next)) continue;
      seen.set(next, d + 1);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * A tier's cable network: its run along z and the parallel runs stacked on it (adjacent, so touching cables join), the
 * chains that feed a bank beside the machines, and every tree's links.
 */
function tierGraph(run: Run, trees: readonly Tree[]): Map<string, string[]> {
  const adjacent = new Map<string, string[]>();
  const join = (a: Vec3, b: Vec3): void => {
    const ka = posKey(a), kb = posKey(b);
    adjacent.set(ka, [...(adjacent.get(ka) ?? []), kb]);
    adjacent.set(kb, [...(adjacent.get(kb) ?? []), ka]);
  };
  for (const chain of [run.cells, ...run.feeders, ...run.stack]) for (let i = 0; i + 1 < chain.length; i++) join(chain[i]!, chain[i + 1]!);
  for (const stack of run.stack) for (const c of stack) join([c[0], c[1] - 1, c[2]] as Vec3, c);
  for (const tree of trees) for (const [a, b] of tree.links) join(a, b);
  return adjacent;
}

interface Sizing {
  stages: Stages;
  /** The cable of each rated run's tier, whether it is short of amps (parallel runs needed) and the runs that needs. */
  cables: Map<number, { cable: Machine; ampsShort: boolean; runs: number; amps: number }>;
  /** Transformer rows per bank, by stage index. */
  rows: Array<{ first: number; placed: number }>;
  /** Volts each unit's packets lose inside the line (not counting the hookup's allowance), by electric unit index. */
  unitLoss: number[];
  /** The amps each unit counts at the volts it gets, by electric unit index. */
  unitAmps: number[];
  /** The cables from the power's entry to each unit's port, by electric unit index; undefined when its port is not wired. */
  unitBlocks: Array<number | undefined>;
  /** Volts each bank's packets lose on the run above before they reach it, by stage index. */
  bankLoss: number[];
  bankBlocks: number[];
  /** The EU/t each bank of the head steps down — the draw of the machines whose nearest entry is that bank — by bank index. */
  bankEu: number[];
  /** The supply tier's consumers with the cables from each landing candidate (by `InternalResult.supplyRun`) to them, for `supplyRunLoss`. */
  supply: SupplyLoss | null;
}

/**
 * What the supply run feeds inside the line — its wired machines with their amps, and the bank below it with its input
 * amps — and how many cables lie between each candidate landing cell (indexed as in `InternalResult.supplyRun`) and each
 * of them. Where the hookup lands is known only once the line is in the world, so its loss is priced then (`supplyRunLoss`).
 */
export interface SupplyLoss {
  tier: number; cable: string; lossPerBlock: number;
  /** How many parallel runs of the cable the line laid; each consumer's amps travel one of them (loss counts that). */
  runs: number;
  /** What to lay instead of this cable to lose less, for `cable_loss_high` (RUK-116, design G2). */
  remedy: string;
  consumers: Array<{ amps: number; blocks: number[] }>;
}

/**
 * The supply tier's loss inside the line when the hookup lands on `InternalResult.supplyRun` cell `landing` (null: unknown,
 * the worst cell counts): the EU/t lost (every consumer's amps over its cables), the tier's `TierLoss` for `Layout.loss`,
 * and `cable_loss_high` when the farthest consumer loses more than `LOSS_WARN_FRACTION` of the supply volts.
 */
export function supplyRunLoss(supply: SupplyLoss | null, landing: number | null): { lossEUt: number; warning: PlanWarning | null; tier: TierLoss | null } {
  if (supply === null) return { lossEUt: 0, warning: null, tier: null };
  const blocksOf = (c: SupplyLoss['consumers'][number]): number => (landing === null ? Math.max(...c.blocks) : c.blocks[landing] ?? Math.max(...c.blocks));
  let lossEUt = 0, worst = 0;
  for (const c of supply.consumers) {
    const blocks = blocksOf(c);
    lossEUt += c.amps * blocks * supply.lossPerBlock;
    worst = Math.max(worst, blocks);
  }
  const volts = voltsOf(supply.tier);
  const lost = worst * supply.lossPerBlock;
  const loss: TierLoss = { tier: supply.tier, cable: supply.cable, lossPerBlock: supply.lossPerBlock, runs: supply.runs,
    worstBlocks: worst, worstVolts: deliveredVolts(volts, lost), lossEUt };
  return { lossEUt, tier: loss, warning: lost > LOSS_WARN_FRACTION * volts ? lossWarning(loss, supply.remedy) : null };
}

/**
 * What to do about a tier's loss (RUK-116, design G2): name the cable of this export that loses least at those volts and
 * amps and what it saves; when the pack has nothing rated for them that loses less, say so and point at the line's length
 * (a supply-tier line's only other knob) or at feeding it from a higher-voltage tap. `amps` is the per-run share: a cable
 * laid in `pickCable`'s `runs` parallel runs is passed `ceil(amps / runs)`, so the remedy names a cable that works in
 * that same layout (the `cable_amps` warning names the run count).
 */
function lossRemedy(pack: Pack, tier: number, amps: number, current: Machine, isSupply: boolean): string {
  const loss = current.cable?.lossPerBlock ?? 0;
  const better = lowerLossCable(pack, { volts: voltsOf(tier), amps }, current);
  if (better?.cable !== undefined) {
    const b = better.cable.lossPerBlock;
    return b === 0 ? `Lay ${better.name} instead: it loses nothing.`
      : `Lay ${better.name} instead: it loses ${fmtRate(b)} V per block, not ${fmtRate(loss)} V.`;
  }
  return `Nothing in this export loses less at ${tierName(tier)}: `
    + (isSupply ? 'build a shorter line, or split the line in two.'
      : 'feed the line from a higher-voltage tap and step down beside the machines, or build a shorter line.');
}

/** `cable_loss_high` for one tier: what it loses and over how much cable, what that costs in EU/t, and the remedy. */
function lossWarning(loss: TierLoss, remedy: string): PlanWarning {
  const volts = voltsOf(loss.tier);
  return { code: 'cable_loss_high',
    text: `The ${tierName(loss.tier)} wiring inside the line loses ${fmtRate(volts - loss.worstVolts)} of ${fmtInt(volts)} V over `
      + `${fmtInt(loss.worstBlocks)} blocks of ${loss.cable} — about ${fmtInt(loss.lossEUt)} EU/t. ${remedy}` };
}

/**
 * Sizes the head and the trees for the volts every consumer really gets (gt-mechanics §3.1, §3.3). For each tier, the
 * power enters at its bank's outermost transformer rows (a lower run) or at either end of the supply run (where the
 * hookup lands is not known yet, so the farther end counts), and a consumer's packets lose `lossPerBlock` volts for
 * every cable from there to it; the supply tier's also lose `supplyLossVolts` on the hookup. Each machine then counts
 * `ceil(EU/t ÷ delivered volts)` amps and each bank takes its input amps at the volts it gets, which may need more
 * transformers (whose rows move the entry) and bigger cables (whose loss differs): repeated until nothing changes,
 * never lowering an amp or a count. A unit whose port is not wired counts the worst wired distance of its tier.
 */
function sizePower(input: InternalInput, stages: Stages, head: { runs: readonly Run[]; banks: readonly Bank[]; headX: number }, trees: readonly Tree[],
  candidates: readonly Vec3[]): Sizing {
  const { pack, placement } = input;
  const length = placement.size[2];
  const supply = stages.supplyTier;
  const supplyLoss = input.supplyLossVolts ?? 0;
  const units = placement.units.filter((u) => u.electric);
  const treesOf = new Map<number, Tree[]>();
  for (const t of trees) treesOf.set(t.tier, [...(treesOf.get(t.tier) ?? []), t]);
  const runOf = new Map(head.runs.map((r) => [r.tier, r]));
  const graphs = new Map(head.runs.map((r) => [r.tier, tierGraph(r, treesOf.get(r.tier) ?? [])]));
  /** The power ports of `tier` no run of its tier reaches. */
  const unreachedOf = (tier: number): Set<string> => new Set((treesOf.get(tier) ?? []).flatMap((t) => [...t.unreached]));
  const runCell = (tier: number, z: number): Vec3 => [runX(supply, tier, head.headX), 0, z];

  let current: Stages = { ...stages, stages: stages.stages.map((s) => ({ ...s })) };
  const pick = (s: Stages): Sizing['cables'] => {
    const cables: Sizing['cables'] = new Map();
    for (const run of head.runs) {
      if (!run.rated) continue;
      const amps = run.tier === supply ? s.supplyAmps : s.stages.find((st) => st.toTier === run.tier)?.ampsOut ?? 0;
      const chosen = pickCable(pack, { volts: voltsOf(run.tier), amps })!;
      cables.set(run.tier, { ...chosen, amps });
    }
    return cables;
  };
  let cables = pick(current);
  let result: Sizing | null = null;
  for (let round = 0; round < MAX_SIZING_ROUNDS; round++) {
    const rows = current.stages.map((s) => bankRows(s.count, length, placement.spineZ, placement.headX > 0));
    const lossPerBlock = (tier: number): number => cables.get(tier)?.cable.cable?.lossPerBlock ?? 0;
    // where the power enters each run: the supply run's two ends, else every bank that feeds it — a lower run is entered
    // at the outermost rows of each bank, so a bank standing beside the machines (design D) is a second way in
    const sources = (tier: number): Vec3[][] => {
      if (tier === supply) return [length === 1 ? [runCell(tier, 0)] : [runCell(tier, 0), runCell(tier, length - 1)]];
      return head.banks.filter((b) => b.toTier === tier)
        .map((b) => bankPositions(b, rows[b.stage]!).map((p) => bankOut(b.facing, p)));
    };
    const reach = new Map(head.runs.map((r) => [r.tier, sources(r.tier).map((group) => group.map((s) => edgesFrom(graphs.get(r.tier)!, s)))]));
    /** The cables a packet crosses from the nearest entry to `p` on `tier`'s network, counted from its farthest cell. */
    const blocksTo = (tier: number, p: Vec3): number | undefined => {
      const key = posKey(p);
      let best: number | undefined;
      for (const group of reach.get(tier) ?? []) {
        let worst: number | undefined;
        for (const seen of group) {
          const d = seen.get(key);
          if (d !== undefined && (worst === undefined || d + 1 > worst)) worst = d + 1;
        }
        if (worst !== undefined && (best === undefined || worst < best)) best = worst;
      }
      return best;
    };
    /** The bank of `tier` whose entry reaches `p` by the shortest path (the entry `blocksTo` measures from); null if none. */
    const feedBank = (tier: number, p: Vec3): number | null => {
      const key = posKey(p);
      const idx = head.banks.map((b, i) => [b.toTier, i] as const).filter(([t]) => t === tier).map(([, i]) => i);
      let best: number | undefined;
      let bank: number | null = null;
      (reach.get(tier) ?? []).forEach((group, g) => {
        let worst: number | undefined;
        for (const seen of group) {
          const d = seen.get(key);
          if (d !== undefined && (worst === undefined || d + 1 > worst)) worst = d + 1;
        }
        if (worst !== undefined && (best === undefined || worst < best)) { best = worst; bank = idx[g]!; }
      });
      return bank;
    };
    const unitBlocks = units.map((u): number | undefined => {
      const feed = Math.min(u.tier, supply);
      const port = u.ports.power;
      return port === null || (treesOf.get(feed)?.length ?? 0) === 0 || unreachedOf(feed).has(posKey(port))
        ? undefined : blocksTo(feed, port);
    });
    const worstOf = (tier: number): number => {
      let worst = 0;
      units.forEach((u, i) => {
        if (Math.min(u.tier, supply) === tier && unitBlocks[i] !== undefined) worst = Math.max(worst, unitBlocks[i]!);
      });
      return worst > 0 ? worst : (runOf.get(tier)?.cells.length ?? length) + 1;
    };
    const unitLoss = units.map((u, i) => lossPerBlock(Math.min(u.tier, supply)) * (unitBlocks[i] ?? worstOf(Math.min(u.tier, supply))));
    const bankBlocks = current.stages.map((s, i) => {
      let worst = 1;
      for (const b of head.banks) if (b.stage === i) {
        for (const p of bankPositions(b, rows[b.stage]!)) worst = Math.max(worst, blocksTo(s.fromTier, bankIn(b.facing, p)) ?? 1);
      }
      return worst;
    });
    const bankLoss = current.stages.map((s, i) => lossPerBlock(s.fromTier) * bankBlocks[i]!);
    const totalLoss = (u: PlacedUnit, i: number): number => unitLoss[i]! + (Math.min(u.tier, supply) === supply ? supplyLoss : 0);
    const unitAmps = units.map((u, i) => Math.ceil(u.euPerTick / deliveredVolts(voltsOf(Math.min(u.tier, supply)), totalLoss(u, i))));
    // the draw each bank steps down: every machine counts at the bank that feeds it, so a bank standing beside the
    // machines (design D) carries the machines beside it and the head's bank carries the rest
    const bankEu = head.banks.map(() => 0);
    units.forEach((u, i) => {
      const feed = Math.min(u.tier, supply);
      if (feed === supply || u.ports.power === null) return;
      const b = feedBank(feed, u.ports.power);
      if (b !== null) bankEu[b]! += u.euPerTick;
    });
    const groups = tierGroups(units.map((u, i) => ({ tier: u.tier, euPerTick: u.euPerTick, lossVolts: totalLoss(u, i) })));
    const lossAbove = (fromTier: number): number => {
      const i = current.stages.findIndex((s) => s.fromTier === fromTier);
      return (i === -1 ? 0 : bankLoss[i]!) + (fromTier === supply ? supplyLoss : 0);
    };
    const next = transformerStages(groups, supply, lossAbove);
    // never lower an amp or a count, so the rounds settle
    const merged: Stage[] = current.stages.map((s) => {
      const n = next.stages.find((x) => x.toTier === s.toTier) ?? s;
      return { ...s, count: Math.max(s.count, n.count), ampsIn: Math.max(s.ampsIn, n.ampsIn), ampsOut: Math.max(s.ampsOut, n.ampsOut) };
    });
    const sized: Stages = { ...current, stages: merged, supplyAmps: Math.max(current.supplyAmps, next.supplyAmps), lossEUt: bankLossEUt(merged) };
    const nextCables = pick(sized);
    const same = sized.supplyAmps === current.supplyAmps && merged.every((s, i) => s.count === current.stages[i]!.count && s.ampsIn === current.stages[i]!.ampsIn
      && s.ampsOut === current.stages[i]!.ampsOut)
      && [...nextCables].every(([tier, c]) => cables.get(tier)?.cable.mteId === c.cable.mteId);
    result = {
      stages: sized, cables: nextCables, rows: merged.map((s) => bankRows(s.count, length, placement.spineZ, placement.headX > 0)), unitLoss, unitAmps, unitBlocks,
      bankLoss, bankBlocks, bankEu, supply: null,
    };
    current = sized;
    cables = nextCables;
    if (same) break;
  }
  const sizing = result!;
  return { ...sizing,
    supply: supplyConsumers(pack, sizing, supply, units, head.banks, graphs.get(supply)!, treesOf.get(supply) ?? [],
      (runOf.get(supply)?.stack.length ?? -1) + 1, candidates) };
}

/**
 * The supply tier's wired machines and every bank it feeds, with the cables from every landing candidate to each.
 * `laidRuns` is how many parallel runs the line really laid (`runs` is what the amps asked for): the remedy is sized
 * for what is built, and the result reports it.
 */
function supplyConsumers(pack: Pack, sizing: Sizing, supply: number, units: readonly PlacedUnit[], banks: readonly Bank[],
  graph: ReadonlyMap<string, readonly string[]>, trees: readonly Tree[], laidRuns: number, candidates: readonly Vec3[]): SupplyLoss | null {
  const chosen = sizing.cables.get(supply);
  if (chosen === undefined) return null;
  const fromCell = candidates.map((c) => edgesFrom(graph, c));
  const blocksAt = (p: Vec3): number[] | undefined => {
    const key = posKey(p);
    const edges = fromCell.map((seen) => seen.get(key));
    return edges.some((d) => d === undefined) ? undefined : edges.map((d) => d! + 1);
  };
  const consumers: SupplyLoss['consumers'] = [];
  units.forEach((u, i) => {
    const port = u.ports.power;
    if (Math.min(u.tier, supply) !== supply || port === null || trees.length === 0
      || trees.some((t) => t.unreached.has(posKey(port)))) return;
    const blocks = blocksAt(port);
    if (blocks !== undefined) consumers.push({ amps: sizing.unitAmps[i]!, blocks });
  });
  const top = sizing.stages.stages.findIndex((s) => s.fromTier === supply);
  if (top !== -1) {
    // every bank of the top stage takes the amps of the machines it feeds where its front touches the supply run: the
    // head's rows, and a bank standing beside the machines (design D) at the far end of the run extended along the line
    const fronts = (b: Bank): number[] | undefined => {
      const rows = bankPositions(b, sizing.rows[top]!).map((p) => blocksAt(bankIn(b.facing, p))).filter((r): r is number[] => r !== undefined);
      return rows.length === 0 ? undefined : candidates.map((_, i) => Math.max(...rows.map((r) => r[i]!)));
    };
    let fed = 0;
    banks.forEach((b, i) => {
      if (b.stage !== top) return;
      const blocks = fronts(b);
      const amps = Math.ceil((sizing.bankEu[i] ?? 0) / voltsOf(supply));
      if (blocks === undefined || amps === 0) return;
      fed += amps;
      consumers.push({ amps, blocks });
    });
    // a machine whose port is not wired counts at the head's bank, the farthest of them all
    const rest = Math.ceil(sizing.stages.stages[top]!.ampsIn) - fed;
    const headBank = banks.find((b) => b.stage === top && b.at === null);
    const headBlocks = rest > 0 && headBank !== undefined ? fronts(headBank) : undefined;
    if (headBlocks !== undefined) consumers.push({ amps: rest, blocks: headBlocks });
  }
  return { tier: supply, cable: chosen.cable.name, lossPerBlock: chosen.cable.cable?.lossPerBlock ?? 0, runs: laidRuns,
    remedy: lossRemedy(pack, supply, Math.ceil(chosen.amps / laidRuns), chosen.cable, true), consumers };
}

/**
 * Lays the head (every run and its parallel runs), the banks and the trees with the cables `sizePower` chose; warns
 * `no_cable` per run, `cable_amps` per run that stays short of amps even with every parallel run the line's box fits,
 * `no_transformer` / `transformer_bank` per bank, then (after `power_tier_low` and `route_failed`, raised while
 * growing) `cable_loss_high` per tier whose farthest consumer loses more than `LOSS_WARN_FRACTION` of its volts inside
 * the line. Returns the cable cells laid per tier, every run included, the internal loss in EU/t, and the loss per
 * tier, tier descending (the supply run's is `supplyRunLoss`'s, once the hookup's landing cell is known).
 */
function layPower(input: InternalInput, head: { runs: readonly Run[]; banks: readonly Bank[] }, trees: readonly Tree[], sizing: Sizing, grid: Grid,
  headWarnings: WarningList, lossWarnings: WarningList): { cells: Map<number, number>; lossEUt: number; tiers: TierLoss[] } {
  const { pack, placement } = input;
  const { stages, cables } = sizing;
  const supply = stages.supplyTier;
  const treesOf = new Map<number, Tree[]>();
  for (const t of trees) treesOf.set(t.tier, [...(treesOf.get(t.tier) ?? []), t]);
  const laidRun = new Map<number, number>();
  for (const run of head.runs) {
    const chosen = cables.get(run.tier);
    if (chosen === undefined) {
      headWarnings.add({ code: 'no_cable', text: `No cable for ${tierName(run.tier)} in this export` });
      continue;
    }
    const { cable, ampsShort, runs, amps } = chosen;
    // the layout fixes a run short of amps by itself — a cable of the tier rated for them (`pickCable`'s first choice,
    // so `ampsShort` already means there is none) and the parallel runs it fits in the line's box: `cable_amps` is
    // raised only when even laying every run that fits leaves the run short
    const laidRuns = run.stack.length + 1;
    if (ampsShort && amps > laidRuns * (cable.cable?.amps ?? 0)) {
      headWarnings.add({ code: 'cable_amps',
        text: `No cable carries ${fmtInt(amps)} A at ${tierName(run.tier)}: run ${fmtInt(runs)} parallel ${cable.name} lines` });
    }
    const laidCells = new Set<string>();
    for (const c of run.cells) {
      grid.lay(c, cable, 'cable', cable.name);
      laidCells.add(posKey(c));
    }
    for (let z = 0; z + 1 < run.cells.length; z++) grid.links.push([run.cells[z]!, run.cells[z + 1]!]);
    // the parallel runs the amps need, each laid directly on the one below (touching cables of one tier join): the loss
    // and the build list count every run laid
    let below = run.cells;
    for (const chain of run.stack) {
      for (const c of chain) {
        grid.lay(c, cable, 'cable', cable.name);
        laidCells.add(posKey(c));
      }
      for (let z = 0; z + 1 < chain.length; z++) grid.links.push([chain[z]!, chain[z + 1]!]);
      for (let z = 0; z < chain.length; z++) grid.links.push([below[z]!, chain[z]!]);
      below = chain;
    }
    // the chains that feed a bank beside the machines (design D): a chain of the head's own starts on a cell the head has
    // just laid, and a bank's drop chain starts on the cell behind its transformer — every cell of a chain that is not
    // cable yet becomes a cable of this tier, so the transformer joins the cable at its front and at its back
    for (const chain of run.feeders) {
      for (let i = 0; i < chain.length; i++) {
        const c = chain[i]!;
        if (!laidCells.has(posKey(c))) {
          grid.lay(c, cable, 'cable', cable.name);
          laidCells.add(posKey(c));
        }
        if (i > 0) grid.links.push([chain[i - 1]!, c]);
      }
    }
    laidRun.set(run.tier, laidCells.size);
  }
  for (const bank of head.banks) {
    const stage = stages.stages[bank.stage]!;
    const transformer = pickTransformer(pack, stage.toTier);
    if (transformer === null) {
      headWarnings.add({ code: 'no_transformer', text: `No ${tierName(stage.toTier)} transformer in this export` });
      continue;
    }
    const cells = bankPositions(bank, sizing.rows[bank.stage]!);
    for (const pos of cells) {
      // the front (the step-down input) touches the higher run, the back feeds the lower one
      grid.lay(pos, transformer, 'transformer', transformer.name, bank.facing);
      if (cables.has(stage.fromTier)) grid.links.push([pos, bankIn(bank.facing, pos)]);
      if (cables.has(stage.toTier)) grid.links.push([pos, bankOut(bank.facing, pos)]);
    }
  }
  // one bank per stage stands in the head, and a bank standing beside the machines (design D) adds to it
  const placedByStage = new Map<number, number>();
  for (const bank of head.banks) {
    const n = bankPositions(bank, sizing.rows[bank.stage]!).length;
    placedByStage.set(bank.stage, (placedByStage.get(bank.stage) ?? 0) + n);
  }
  for (const [stage, placed] of [...placedByStage].sort((a, b) => a[0] - b[0])) {
    const s = stages.stages[stage];
    const transformer = s === undefined ? null : pickTransformer(pack, s.toTier);
    if (transformer !== null && s!.count > placed) {
      headWarnings.add({ code: 'transformer_bank', text: `Put ${s!.count - placed} more ${transformer.name} beside the bank` });
    }
  }
  const cells = new Map<number, number>();
  for (const run of head.runs) {
    const chosen = cables.get(run.tier);
    const tierTrees = treesOf.get(run.tier) ?? [];
    if (chosen === undefined || tierTrees.length === 0) continue;
    let treeCells = 0;
    for (const tree of tierTrees) {
      for (const c of tree.cells) grid.lay(c, chosen.cable, 'cable', chosen.cable.name);
      grid.links.push(...tree.links);
      for (const { pos, unit } of tree.ports) if (!tree.unreached.has(posKey(pos))) grid.links.push([pos, step(pos, unit.facing)]);   // into the machine or energy hatch
      treeCells += tree.cells.length;
    }
    cells.set(run.tier, (laidRun.get(run.tier) ?? run.cells.length) + treeCells);
  }

  // the loss on the lower runs: every machine's and bank's amps over its own path (gt-mechanics §3.3); the supply
  // run's depends on where the hookup lands, so `supplyRunLoss` prices it
  const units = placement.units.filter((u) => u.electric);
  let lossEUt = 0;
  const lostEUt = new Map<number, number>();
  const worst = new Map<number, { volts: number; blocks: number }>();
  const note = (tier: number, lossEUtOfTier: number, volts: number, blocks: number | undefined): void => {
    lostEUt.set(tier, (lostEUt.get(tier) ?? 0) + lossEUtOfTier);
    if (blocks === undefined) return;
    const known = worst.get(tier);
    if (known === undefined || volts > known.volts) worst.set(tier, { volts, blocks });
  };
  units.forEach((u, i) => {
    const feed = Math.min(u.tier, supply);
    if (feed === supply) return;
    lossEUt += sizing.unitAmps[i]! * sizing.unitLoss[i]!;
    note(feed, sizing.unitAmps[i]! * sizing.unitLoss[i]!, sizing.unitLoss[i]!, sizing.unitBlocks[i]);
  });
  stages.stages.forEach((s, i) => {
    if (s.fromTier === supply) return;
    lossEUt += s.ampsIn * sizing.bankLoss[i]!;
    note(s.fromTier, s.ampsIn * sizing.bankLoss[i]!, sizing.bankLoss[i]!, sizing.bankBlocks[i]);
  });
  // the loss reported per tier (RUK-116, design G2): the runs are listed supply first, so tier descending; the supply
  // run's entry is `supplyRunLoss`'s, which knows where the hookup lands
  const tiers: TierLoss[] = [];
  for (const run of head.runs) {
    if (run.tier === supply) continue;                                                          // priced by `supplyRunLoss`
    const chosen = cables.get(run.tier);
    if (chosen === undefined) continue;                                                       // no cable for the tier: it is `no_cable`
    const volts = voltsOf(run.tier);
    const laidRuns = run.stack.length + 1;
    const w = worst.get(run.tier);
    const lost = w?.volts ?? 0;
    const loss: TierLoss = { tier: run.tier, cable: chosen.cable.name, lossPerBlock: chosen.cable.cable?.lossPerBlock ?? 0,
      runs: laidRuns, worstBlocks: w?.blocks ?? 0, worstVolts: deliveredVolts(volts, lost), lossEUt: lostEUt.get(run.tier) ?? 0 };
    tiers.push(loss);
    if (lost > LOSS_WARN_FRACTION * volts) lossWarnings.add(lossWarning(loss, lossRemedy(pack, run.tier, Math.ceil(chosen.amps / laidRuns), chosen.cable, false)));
  }
  return { cells, lossEUt, tiers };
}

/** Local cells a supply-tier cable must not touch: other tiers' cables, every transformer, machines below the supply. */
function keepAwayCells(input: InternalInput, supply: number, head: { runs: readonly Run[] }, trees: readonly Tree[], grid: Grid): Vec3[] {
  const cells: Vec3[] = [];
  const laid = new Set(grid.blocks.map((b) => posKey(b.pos)));
  for (const run of head.runs) if (run.tier !== supply) for (const c of runCells(run)) if (laid.has(posKey(c))) cells.push(c);
  for (const tree of trees) if (tree.tier !== supply) cells.push(...tree.cells);
  for (const b of grid.blocks) if (b.role === 'transformer') cells.push(b.pos);
  for (const u of input.placement.units) {
    const cell = u.electric && u.tier < supply ? powerCell(u) : null;
    if (cell !== null) cells.push(cell);
  }
  return uniquePositions(cells);
}

interface FluidPlan { net: FluidNet; ports: Vec3[]; tailRoot: Vec3 | null }

/** Every net's ports and, for a net that enters or leaves the line, its root above the tail. */
function planFluids(input: InternalInput): FluidPlan[] {
  const { placement } = input;
  let tail = 0;
  return [...input.fluids].sort((a, b) => compareText(a.key, b.key)).map((net): FluidPlan => ({
    net, ports: uniquePositions([...net.producers, ...net.consumers]),
    tailRoot: net.atTail ? [placement.tailX, input.tailFluidY + tail++, placement.spineZ] : null,
  }));
}

/** The cells a net connects to: its ports and its tail root. */
function fluidCellsOf(plan: FluidPlan): Vec3[] {
  return plan.tailRoot === null ? plan.ports : [...plan.ports, plan.tailRoot];
}

/**
 * One pipe tree per fluid, in key order: from the tail root (a fluid that enters or leaves the line) or the first free
 * producer port to every other port of the net. Port cells link into their machine or hatch: down from a port above it,
 * else toward the hatch whose front faces the port. The box reaches up
 * to the highest tail root, which may sit above the units. A net that cannot reach every port in it, walled in by what
 * is laid already (a higher tier's cable that crosses the spine one block up, another fluid's pipe), is grown again in
 * a box one block above everything laid so far, so it climbs over the wall (the line may then stand taller); a net
 * that reaches every port in the first box keeps that tree. `pipeAt` records which net's fluid each laid pipe cell
 * carries.
 */
function pipeFluids(input: InternalInput, plans: readonly FluidPlan[], fluidCells: ReadonlySet<string>, powerPorts: ReadonlySet<string>,
  pipeAt: Map<string, StuffKey>, grid: Grid): InternalResult['fluidPipes'] {
  const { pack, placement } = input;
  const [w, h, l] = placement.size;
  const top = plans.reduce((y, p) => Math.max(y, p.tailRoot?.[1] ?? 0), h);
  const bounds: PathBounds = { min: [0, 0, 0], max: [w - 1, top, l - 1] };
  const inside = (p: Vec3) => p.every((v, i) => v >= bounds.min[i]! && v <= bounds.max[i]!);
  const portUnit = new Map<string, PlacedUnit>();
  for (const u of placement.units) for (const p of [...u.ports.fluidIn, ...u.ports.fluidOut]) if (!portUnit.has(posKey(p))) portUnit.set(posKey(p), u);
  // the side of each port that touches its hatch or machine: down for a port above, a hatch's front elsewhere
  const portSide = new Map<string, number>();
  for (const u of placement.units) {
    u.ports.fluidIn.forEach((p, i) => portSide.set(posKey(p), u.ports.fluidInSides[i] ?? DOWN));
    u.ports.fluidOut.forEach((p, i) => portSide.set(posKey(p), u.ports.fluidOutSides[i] ?? DOWN));
  }
  const pipes: InternalResult['fluidPipes'] = [];
  for (const plan of plans) {
    const { net } = plan;
    const fail = (ports: readonly Vec3[]) => {
      for (const p of ports) {
        const unit = portUnit.get(posKey(p));
        if (unit !== undefined) grid.warnings.add({ code: 'route_failed', stepId: unit.stepId, text: `Could not lay the ${net.name} pipe to ${unit.name} — connect it by hand` });
      }
    };
    const pipe = pickFluidPipe(pack, net.litresPerSecond);
    if (pipe === null) {
      grid.warnings.add({ code: 'no_pipe', text: `No GT fluid pipe in this export: connect ${net.name} by hand` });
      continue;
    }
    const own = new Set(fluidCellsOf(plan).map(posKey));
    const passable = (p: Vec3) => {
      const key = posKey(p);
      // a cell this net shares with another (one port above a singleblock) is free until either lays a pipe on it
      return !grid.isTaken(p) && !powerPorts.has(key) && (own.has(key) || !fluidCells.has(key));
    };
    const candidates = plan.tailRoot !== null ? [plan.tailRoot] : [...net.producers, ...net.consumers].sort(comparePos);
    const root = candidates.find((p) => inside(p) && passable(p));
    if (root === undefined) {
      fail(plan.ports);
      continue;
    }
    const others = plan.ports.filter((p) => posKey(p) !== posKey(root));
    let tree: TreeResult = others.length === 0 ? { cells: [], links: [], unreached: [] } : growTree([root], others, { bounds, passable });
    if (tree.unreached.length > 0) {
      // walled in: once more, with room to climb over everything laid so far
      const highest = [...input.occupied, ...grid.blocks].reduce((y, b) => Math.max(y, b.pos[1]), top);
      const over = growTree([root], others, { bounds: { min: bounds.min, max: [w - 1, highest + 1, l - 1] }, passable });
      if (over.unreached.length < tree.unreached.length) tree = over;
    }
    const label = `${pipe.name} (${net.name})`;
    for (const c of [root, ...tree.cells]) {
      grid.lay(c, pipe, 'pipe', label);
      pipeAt.set(posKey(c), net.key);
    }
    grid.links.push(...tree.links);
    const unreached = new Set(tree.unreached.map(posKey));
    for (const p of plan.ports) if (!unreached.has(posKey(p))) grid.links.push([p, step(p, portSide.get(posKey(p)) ?? DOWN)]);
    fail(tree.unreached);
    pipes.push({ key: net.key, name: net.name, pipe, cells: 1 + tree.cells.length });
  }
  return pipes;
}

/**
 * A pump cover on every producing face, sized to the litres it must move (a face two nets share moves both), sorted by
 * pos, then face; `cover_rate` once per step when no pump up to the group's tier moves that much. A face whose cell
 * (the port it opens onto) holds the pipe of one fluid while the face also exports another gets no pump, since the
 * pump would push that other fluid into the pipe (a singleblock's one top port, taken by another net): it gets
 * `fluid_port_shared` once per step instead, and no `cover_rate` check.
 */
function pumpCovers(input: InternalInput, plans: readonly FluidPlan[], pipeAt: ReadonlyMap<string, StuffKey>, grid: Grid): HostCover[] {
  const { pack, placement, groupTier } = input;
  // `keys`: the fluids the face exports, in key order (the plans are)
  const faces = new Map<string, { pos: Vec3; side: number; stepId: string; rate: number; keys: StuffKey[] }>();
  for (const { net } of plans) {
    for (const f of net.faces) {
      const key = `${posKey(f.pos)}/${f.side}`;
      const known = faces.get(key);
      if (known === undefined) faces.set(key, { pos: [...f.pos], side: f.side, stepId: f.stepId, rate: f.rate, keys: [net.key] });
      else {
        known.rate += f.rate;
        known.keys.push(net.key);
      }
    }
  }
  const names = new Map(placement.units.map((u) => [u.stepId, u.name]));
  const fluidNames = new Map(plans.map(({ net }) => [net.key, net.name]));
  const fluidName = (key: StuffKey) => fluidNames.get(key) ?? key;
  const warned = new Set<string>();
  const sharedWarned = new Set<string>();
  const covers: HostCover[] = [];
  for (const f of [...faces.values()].sort((a, b) => comparePos(a.pos, b.pos) || a.side - b.side)) {
    const piped = pipeAt.get(posKey(step(f.pos, f.side)));
    if (piped !== undefined && f.keys.some((k) => k !== piped)) {
      if (!sharedWarned.has(f.stepId)) {
        sharedWarned.add(f.stepId);
        const others = f.keys.filter((k) => k !== piped).map(fluidName);
        grid.warnings.add({ code: 'fluid_port_shared', stepId: f.stepId,
          text: `${names.get(f.stepId) ?? f.stepId}: the ${fluidName(piped)} pipe uses the cell above it, so a pump there would push `
            + `${joinNames(others)} into that pipe — no pump placed; pump ${joinNames(f.keys.map(fluidName))} out of another side by hand` });
      }
      continue;
    }
    const pick = pickPump(pack, f.rate, groupTier);
    covers.push({ pos: f.pos, cover: { face: FACES[f.side]!, item: pick.key, settings: { mode: 'export', allowInput: false, rate: f.rate, unit: 'L/s' } } });
    if (pick.short && !warned.has(f.stepId)) {
      warned.add(f.stepId);
      grid.warnings.add(coverRateWarning('pump', pick, f.rate, groupTier, names.get(f.stepId) ?? f.stepId, f.stepId));
    }
  }
  return covers;
}

/** The cells a power hookup may land on: the supply tier's runs (the first of `head.runs`) and trees, kept to the
 * line's outer boundary; the run unfiltered when its trees share no boundary cell, so a line always has one. */
function supplyLanding(input: InternalInput, supplyTier: number, head: { runs: readonly Run[] }, trees: readonly Tree[]): Vec3[] {
  const cells = [...runCells(head.runs[0]!), ...trees.filter((t) => t.tier === supplyTier).flatMap((t) => t.cells)];
  const onBorder = cells.filter((c) => onBoundary(c, input.placement.size));
  return uniquePositions(onBorder.length > 0 ? onBorder : head.runs[0]!.cells);
}

/** `b` with, per stage and for the supply run, the larger of the two stages' amps: the estimate the next sizing round
 * of `routeInternal` plans its parallel runs for. The stage lists cover the same tiers in the same order. */
function ampMax(a: Stages, b: Stages): Stages {
  return { ...b, supplyAmps: Math.max(a.supplyAmps, b.supplyAmps),
    stages: b.stages.map((s, i) => {
      const e = a.stages[i]!;
      return { ...s, count: Math.max(e.count, s.count), ampsIn: Math.max(e.ampsIn, s.ampsIn), ampsOut: Math.max(e.ampsOut, s.ampsOut) };
    }) };
}

/**
 * The power head, the cable trees per feed tier and the fluid-pipe trees, on cells inside the line that no unit, mode
 * block, reserved air cell or earlier route uses and that touch no unit run by hand (`handRunSurroundings`). Without
 * `stages` (no electric unit) nothing is wired.
 */
export function routeInternal(input: InternalInput): InternalResult {
  const { placement, stages } = input;
  let grid = new Grid(input);
  const fluids = planFluids(input);
  const fluidCells = new Set(fluids.flatMap(fluidCellsOf).map(posKey));
  const powerPorts = new Set(placement.units.flatMap((u) => (u.electric && u.ports.power !== null ? [posKey(u.ports.power)] : [])));

  let supplyRun: Vec3[] = [];
  const cables: InternalResult['cables'] = [];
  let sized: Stages | null = null;
  let lossEUt = 0;
  let tiers: TierLoss[] = [];
  let supply: SupplyLoss | null = null;
  let keepAway: Vec3[] = [];
  if (stages !== null) {
    // A run's parallel runs are laid for the amps it carries, and the amps it carries include the loss the runs
    // themselves cut: plan and size, then plan again for at least the amps the sizing found, and so on. Sizing for
    // more runs never asks for more amps than sizing for fewer, so the estimate only grows to a fixed point, here
    // after at most a couple of rounds.
    let est = stages;
    let head = planHead(input, est, grid, input.banksBesideMachines === true);
    let routeWarnings = new WarningList();
    warnUnderVoltage(placement.units.filter((u) => u.electric), stages.supplyTier, routeWarnings);
    let trees = growTrees(input, stages, head, fluidCells, grid, routeWarnings);
    let sizing = sizePower(input, stages, head, trees, supplyLanding(input, stages.supplyTier, head, trees));
    for (let pass = 0; pass < 4; pass++) {
      const next = ampMax(est, sizing.stages);
      const grown = next.supplyAmps > est.supplyAmps
        || next.stages.some((s, i) => s.ampsIn > est.stages[i]!.ampsIn || s.ampsOut > est.stages[i]!.ampsOut);
      est = next;
      if (!grown) break;
      grid = new Grid(input);
      head = planHead(input, est, grid, input.banksBesideMachines === true);
      routeWarnings = new WarningList();
      warnUnderVoltage(placement.units.filter((u) => u.electric), stages.supplyTier, routeWarnings);
      trees = growTrees(input, stages, head, fluidCells, grid, routeWarnings);
      sizing = sizePower(input, stages, head, trees, supplyLanding(input, stages.supplyTier, head, trees));
    }
    const landingCells = supplyLanding(input, stages.supplyTier, head, trees);
    const headWarnings = new WarningList();
    const lossWarnings = new WarningList();
    const laid = layPower(input, head, trees, sizing, grid, headWarnings, lossWarnings);
    // the order the plan's tests read: head, then routing, then loss
    for (const w of [...headWarnings.list, ...routeWarnings.list, ...lossWarnings.list]) grid.warnings.add(w);
    sized = sizing.stages;
    lossEUt = laid.lossEUt;
    tiers = laid.tiers;
    supply = sizing.supply;
    supplyRun = landingCells;
    for (const run of head.runs) {
      const chosen = sizing.cables.get(run.tier);
      // `cells` counts every cable cell laid for the tier (every run, its feeders and trees), `runs` the runs laid
      if (chosen !== undefined) {
        cables.push({ tier: run.tier, cable: chosen.cable, cells: laid.cells.get(run.tier) ?? run.cells.length, runs: run.stack.length + 1 });
      }
    }
    keepAway = keepAwayCells(input, stages.supplyTier, head, trees, grid);
  }
  const pipeAt = new Map<string, StuffKey>();
  const fluidPipes = pipeFluids(input, fluids, fluidCells, powerPorts, pipeAt, grid);
  const covers = pumpCovers(input, fluids, pipeAt, grid);
  return { blocks: grid.finish(), covers, supplyRun, cables, fluidPipes, warnings: grid.warnings.list, stages: sized, lossEUt, tiers, supply, keepAway };
}
