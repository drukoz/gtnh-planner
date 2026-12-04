// What the flow diagram shows (spec §3.9, fix spec §6.2), as pure functions: the boxes and arrows of a plan — a card per
// step listing the goods it takes and makes as rows (each row an ELK port, so an arrow leaves the row of its good), its
// head a machine readout (Phase 2 spec §7: the machine, its tier and count, its power, how busy), a small card beside
// each step that takes a bought good, a red small card where nothing supplies an input, a small card for each good left over, the
// target, and supporting lines drawn open around their steps or collapsed into one box (a step that cannot avoid a
// material on the avoid list badged, spec §3.3) — the ELK graph that lays them out (web-stack §7) and the
// laid-out picture read back from it, what a focus lights (an item, a box or an arrow), what does not add up, the rate
// and overclock texts (the shared formatter of fix spec §6.1), the word for each kind of import, the settings patches
// the panels send (fix spec §6.3), each with the whole new value of one setting, the numbers of the step panel's
// recipe card (Phase 2 spec §8: its slots and stack counts, its readouts, its overclock chips and its energy bar), and
// what a new layout changed of the last, which the diagrams glide (Phase 2 spec §16.3). Base materials sit on the left
// and the target on the right.

import { cardBodyTop, cardGeometry, tileCentre, STUB_HEAD, STUB_HEIGHT, STUB_WIDTH, type CardShape } from './card-model.ts';
import type { ElkExtendedEdge, ElkNode, ElkPort } from 'elkjs/lib/elk-api.js';
import { isFluidKey, type StuffKey } from '../../shared/keys.ts';
import { TIER_NAMES, V } from '../../shared/gt/tiers.ts';
import { GT_NS, isPseudoMachineId, localOf, MC_MACHINES, MC_NS, nsOf } from '../../shared/ids.ts';
import { joinNames } from '../../shared/layout/format.ts';
import { indexPlan, issueText, type PlanIndex, type PlanIssue, type PlanIssueCode } from '../../shared/plan/balance.ts';
import { settingsHash } from '../../shared/project/settings-hash.ts';
import type { Product } from '../../shared/types/pack.ts';
import { FREE_KEYS, type LeafClass, type Plan, type PlanFlow, type PlanSettings, type PlanStep, type PlanWarning } from '../../shared/types/plan.ts';
import { formatDuration, formatNumber, formatPercent, formatRate } from '../format.ts';
import { isUnknownMachineKey, machineKeyOf } from '../state/machine-key.ts';
import { toggleList } from './settings-model.ts';

export { formatNumber, formatRate };

/** What a box stands for (fix spec §6.2). Numbers are fixed: never renumber or reuse one; a new kind takes the next number. */
export const FlowNodeKind = { Step: 0, Import: 1, Missing: 2, Sink: 3, Out: 4, Line: 5 } as const;
export type FlowNodeKind = (typeof FlowNodeKind)[keyof typeof FlowNodeKind];

/** The text a kind becomes in the page: the box's CSS class and its `data-kind` attribute (styles.css and the browser tests read these). */
export const FLOW_KIND_CLASS: Readonly<Record<FlowNodeKind, string>> = {
  [FlowNodeKind.Step]: 'step', [FlowNodeKind.Import]: 'import', [FlowNodeKind.Missing]: 'missing',
  [FlowNodeKind.Sink]: 'sink', [FlowNodeKind.Out]: 'out', [FlowNodeKind.Line]: 'line',
};

/**
 * One good on the edge of a box (fix spec §6.2): taken on the left (`in`) or made on the right (`out`), its ELK port
 * `<node id>|<side>|<key>`, its name and rate as the box shows them, whether it is what the step is for (`main`: first
 * and bold), what does not add up about it (`issue`) and the share behind that: of a good several steps make, what this
 * one makes; of an input supplied short, what it gets; of a good both bought and made, what is bought.
 */
export interface FlowRow {
  side: 'in' | 'out'; key: StuffKey; port: string; name: string; rate: string; main?: boolean; issue?: PlanIssueCode; share?: string;
  // optional addition
  /** The rate behind `rate`, per second (the first producer of a good is the one that makes most of it). */
  perSecond?: number;
}

export interface FlowNode {
  id: string; kind: FlowNodeKind; key: StuffKey | null; title: string; lines: string[];
  owned: 'all' | 'some' | 'none'; width: number; height: number;
  /** Its goods: the inputs, then the outputs with the main one first. A stub has one row, the target box one. */
  rows: FlowRow[];
  // optional addition
  /**
   * A step that uses goods on the avoid list because nothing at the tier avoids them (`avoid-unavoidable`): the badge
   * text below its lines (one line more of height) and the warnings behind it.
   */
  avoidBadge?: { text: string; warnings: string[] };
  // optional addition
  /** The name of `key`, for its icon's tooltip and accessible name. */
  keyName?: string;
  // optional additions (fix spec §6.2)
  /** An import stub's kind of import, drawn with the CSS class `leaf-<class>`. */
  leaf?: LeafClass;
  /** The open supporting line (`line:<key>`, a `FlowGroup`) whose box holds this one. */
  group?: string;
  // optional addition (Phase 2 spec §7.2)
  /** A step box's machine readout, which its head draws in place of `lines[0]` (every step has one; no stub or line does). */
  machine?: MachineReadout;
}

/**
 * A step box's machine readout (Phase 2 spec §7): what the head draws in place of `lines[0]`, which stays as its words. The machine's icon
 * (`gregtech:gt.blockmachines@<mteId>` for a GT machine, the crafting table's or the furnace's for a pseudo machine, `<machineId>@0` for a
 * machine of another mod, none by hand); its voltage tier (none by
 * hand or on a pseudo machine, plan ruling pseudo-tier-chip); its machines, "×5" or "×1 shared" for a pool's (none by hand, so `count` is
 * null for a hand step only); its power (none by hand or at 0 EU/t); how busy, between 0 and 1, in the box's words, and from 90 % `high`;
 * its amperage, "4A", when the machine takes more than 1 A, else null.
 */
export interface MachineReadout {
  iconKey: StuffKey | null; tier: { name: string; slug: string } | null; count: string | null; power: string | null;
  busy: number; busyText: string; high: boolean;
  amps: string | null;
}

/**
 * What a raw input is, in the words of fix spec §6.2 (the flow's import stubs and the raw-material panel's header); the
 * Materials badges keep their own words (`LEAF_BADGES`, ruling P26).
 */
export const LEAF_WORD: Record<LeafClass, string> = {
  free: 'free',
  direct: 'mined',
  byproduct: 'ore byproduct',
  derived: 'bought (made elsewhere)',
  natural: 'gathered',
  stop: 'supplied (we make it)',
  unavailable: 'not reachable',
};

/**
 * One arrow, from an output port to an input port: the good, its rate (per second and as text), the rate as its label
 * only where a port at either end has two or more arrows (the box rows say it otherwise), and its accessible name
 * "name · rate · From → To".
 */
export interface FlowEdge {
  id: string; from: string; to: string; key: StuffKey; fromPort: string; toPort: string; perSecond: number; name: string; rate: string;
  label?: string; title: string;
  // optional addition (Phase 2 spec §6.4, P2-D36)
  /** Where it runs, "From → To", the end of its title: its tooltip's third line, under its good and its rate. */
  route?: string;
}

/** An open supporting line (fix spec §6.2): an ELK compound node `line:<key>` titled "<name> line" around its boxes. */
export interface FlowGroup { id: string; key: StuffKey; title: string; nodes: string[] }

export interface FlowGraph {
  nodes: FlowNode[]; edges: FlowEdge[];
  /** The supporting lines drawn open, each around its steps and their stubs. */
  groups: FlowGroup[];
  /** Imports in the first column, stacked together, instead of beside the step that takes them. */
  importsInOneColumn: boolean;
}

export interface FlowLayout {
  width: number; height: number;
  /** Where each box sits in the diagram (open supporting lines' boxes included). */
  nodes: Array<FlowNode & { x: number; y: number }>;
  /** `labelAt` (an addition): the centre of the edge's label where ELK placed it; `labelBox` (an addition): that box. */
  edges: Array<FlowEdge & { points: Array<[number, number]>; labelAt?: [number, number]; labelBox?: Box }>;
  /** The open supporting lines, around their boxes. */
  groups: Array<FlowGroup & { x: number; y: number; width: number; height: number }>;
  /** The left-over band's frame (RUK-740), below everything else; absent when nothing is left over. */
  leftOver?: Box;
}

/** A rectangle in diagram coordinates. */
export interface Box { x: number; y: number; width: number; height: number }

/** What the diagram lights up (fix spec §6.2 focus mode): one item, one box or one arrow, or nothing (`flow-focus.ts` keeps it). */
export type Focus = { kind: 'item'; key: StuffKey } | { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null;

/** What a focus lights (fix spec §6.2): boxes, arrows and rows (ports), and of the boxes those that make and that take. */
export interface FocusSets { nodes: Set<string>; edges: Set<string>; ports: Set<string>; producers: Set<string>; consumers: Set<string> }

/** How what a focus does not light is drawn (fix spec §6.2): dimmed, at the stylesheet's `.flow-canvas.focusing .dim` opacity. */
export const DIM_OPACITY = 0.18;

/** Box widths come from their text, between these (fix spec §6.2). */
export const MIN_NODE_WIDTH = 190;
export const MAX_NODE_WIDTH = 380;
/** A box is this tall for its title, plus this much per line of text, plus this much per row. */
export const NODE_TITLE_HEIGHT = 28;
export const NODE_LINE_HEIGHT = 16;
export const ROW_HEIGHT = 18;
/** A step's or a line's "Input | Output" header above its rows (RUK-741). */
export const IO_HEAD_HEIGHT = 14;
/** Between a two-column box's input column and its output column. */
export const COLUMN_GAP = 12;
/** The most characters a material's name takes in the diagram; a longer one is cut to `MAX_NAME_CHARS - 1` and "…" (its full name is in the tooltip). */
export const MAX_NAME_CHARS = 14;
/** Estimated text widths per character: the 13 px semibold title, and the 11.5 px lines and rows. */
export const TITLE_CHAR_WIDTH = 7.4;
export const TEXT_CHAR_WIDTH = 6.2;
/** From a box's side to its text; and the room an item icon takes with the gap after it. */
export const TEXT_LEFT = 8;
export const ICON_SPACE = 20;
/** The room the open/collapse button takes at the right of a collapsed line's title. */
export const TOGGLE_SPACE = 28;
/** Over this many steps a plan starts with its supporting lines collapsed (fix spec §6.2). */
export const LINE_COLLAPSE_STEPS = 25;
const TICKS_PER_SECOND = 20;
/** Edge label boxes for ELK: the label font is about this wide per character and this tall. */
const LABEL_CHAR_WIDTH = 6.5;
const LABEL_PADDING = 8;
const LABEL_HEIGHT = 14;
/** How far right of its drop, and above its lane, an arrow into the left-over band puts its rate label (RUK-817). */
const DROP_LABEL_GAP = 3;

/** The width of an edge label box for `text`, as ELK is given it. */
function labelWidth(text: string): number {
  return Math.ceil(text.length * LABEL_CHAR_WIDTH) + LABEL_PADDING;
}

/**
 * An ELK port is a tiny box on the edge of its box, centred on its row, so ELK ends the arrow on that row: on the port's
 * outer face, `PORT_SIZE` outside the box (where FlowView's flange has its outer face too).
 */
export const PORT_SIZE = 2;
/**
 * A step box's machine readout (Phase 2 spec §7.2): a 46 px head holding the machine's 32 px icon in a 36 px slot at (8, 6), the title beside
 * it and a row of 16 px chips (the tier's, then the count's) and the power; under it a 16 px busy band, a 6 px track 5 px down it, the
 * percentage at its right end. A chip is its text at `CHIP_CHAR_WIDTH` a character with `CHIP_PADDING` each side: 10 px a character, not
 * spec §7.2's 9, holds every tier label in the fallback face as well as in Pixelify 13 px (ledger ruling P2-R8: with the web fonts refused,
 * MV is 19.5 px and a bold MAX 28.9 px), and a count's VT323 digits either way (spec §25).
 */
export const MACHINE_ICON = 32;
export const MACHINE_SLOT = 36;
export const STEP_HEAD_HEIGHT = 46;
export const BUSY_BAND = 16;
export const CHIP_HEIGHT = 16;
export const CHIP_PADDING = 5;
export const CHIP_CHAR_WIDTH = 10;
/** The slot's top; the readout's title, chips and power start right of the slot: 8 + 36 + 8. */
export const SLOT_TOP = 6;
export const READOUT_LEFT = TEXT_LEFT + MACHINE_SLOT + TEXT_LEFT;
/** Between two chips; between the last chip and the power, which needs 2 px more. */
export const CHIP_GAP = 4;
export const POWER_GAP = 6;
/** The busy band's track: its height and its top in the band; it is at least this long, with this gap before the band's percentage. */
export const BUSY_TRACK_HEIGHT = 6;
export const BUSY_TRACK_TOP = 5;
const BUSY_GAP = 6;
/** The room the band leaves for its percentage: the widest share `formatPercent` writes below a whole 100 % (`121%` is narrower). */
const WIDEST_BUSY = '>99.9%';
/** What a hand step's chip row says in place of its tier, its machines and its power. */
export const HAND_WORDS = 'by hand';
/** From this share up the busy band's fill is the amber of a machine that is nearly always busy. */
const HIGH_BUSY = 0.9;
/** The block every GT machine item belongs to: its meta is the machine's MTE id (the server's resolver, `assets/resolve.ts`). */
const GT_MACHINE_BLOCK = 'gregtech:gt.blockmachines';
/** The items of the two pseudo machines that have one, by their machine ids (the keys `PSEUDO_MACHINE_ENTRIES` gives them,
 *  server/pack/machines.ts:41-44, which a unit test compares these with); `mc:hand` has no item at all. */
const PSEUDO_MACHINE_ICONS: Readonly<Record<string, StuffKey>> = Object.freeze({
  [MC_MACHINES.CRAFTING_TABLE]: 'minecraft:crafting_table@0',
  [MC_MACHINES.FURNACE]: 'minecraft:furnace@0',
});
/** Room around the boxes of an open supporting line; its title sits in the top band. */
const GROUP_PADDING = '[top=36,left=12,bottom=12,right=12]';
/** The left-over band (RUK-740): from the bottom of the rest of the diagram to its first arrow lane; between two lanes. */
export const LEFT_OVER_GAP = 24;
export const LANE_STEP = 6;
/** The band's frame: its title band's height and the room inside its sides and bottom; between two left-over boxes. */
export const LEFT_OVER_TITLE = 28;
export const LEFT_OVER_PAD = 12;
export const LEFT_OVER_SPACING = 28;
/** An arrow into the band: how far right of its maker it drops (one lane's drop `DROP_STEP` further than the last, over 4), and how far left of its box it comes down. */
export const DROP_GAP = 10;
export const DROP_STEP = 5;
export const APPROACH = 14;
/** The words of the band's title. */
export const LEFT_OVER_WORDS = 'Left over: not used in this line';

/** The narrowest the band's frame may be: its title at `TITLE_CHAR_WIDTH` a character with `LEFT_OVER_PAD` each side. */
export function leftOverTitleWidth(): number {
  return textWidth(LEFT_OVER_WORDS, TITLE_CHAR_WIDTH) + 2 * LEFT_OVER_PAD;
}

const RAW = 'raw';
const OUT = 'out';
const SINK = 'sink';

/** The layout options of web-stack §7, with fix spec §6.2's for ports, supporting lines and a stable order. */
const LAYOUT_OPTIONS = {
  'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
  'elk.layered.spacing.nodeNodeBetweenLayers': '60',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.layered.cycleBreaking.strategy': 'DEPTH_FIRST',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
};
const LAYER_CONSTRAINT = 'elk.layered.layering.layerConstraint';

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Decimal text without trailing zeros (and without a trailing point). */
function trimZeros(text: string): string {
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** A tier's name; a tier outside 0..14 shows as its number instead of breaking the diagram. */
export function tierText(t: number): string {
  return TIER_NAMES[t] ?? `tier ${t}`;
}

/** A tier's colour class name, `ulv` … `max` (`.tier-<slug>`, which the recipe card's chips share); `unknown` outside 0..14. */
export function tierSlug(t: number): string {
  return TIER_NAMES[t]?.toLowerCase() ?? 'unknown';
}

/**
 * The item a machine is drawn as (Phase 2 spec §7.2, M3b): a GT machine's item, whose meta is its MTE id; the crafting
 * table's and the vanilla furnace's for those pseudo machines, the keys the server gives them (`PSEUDO_MACHINE_ENTRIES`,
 * server/pack/machines.ts: a unit test compares them); a machine of another mod the item of its own machine id
 * (`<machineId>@0`, the key the pack's `Machine.itemKey` and the build list use), whose texture the asset lookup returns
 * when the pack has one and whose plain-colour placeholder `ItemIcon` draws when it does not; none by hand, for the
 * by-hand pseudo machine, and for a machine the plan names by nothing.
 */
export function machineIconKey(machine: PlanStep['machine'], handCraft: boolean): StuffKey | null {
  if (handCraft) return null;
  const id = machineKeyOf(machine);
  const ns = nsOf(id);
  if (ns === GT_NS) return `${GT_MACHINE_BLOCK}@${localOf(id)}`;
  if (ns === MC_NS) return PSEUDO_MACHINE_ICONS[id] ?? null;
  return isUnknownMachineKey(id) ? null : `${id}@0`;
}

/**
 * What a step box's head shows of its machine (Phase 2 spec §7.2, `MachineReadout`). Add-on 17's farm steps are machine steps (plan ruling
 * farm-step-readout): a Tree Growth Simulator's tier is its energy hatch's and a Crop Manager's its own, so they have their chip; a Crop
 * Manager's fraction of an EU/t reads as `formatNumber` writes it ("0.107 EU/t"). How busy reads as the box's words do (`lines[0]`), and
 * the band holds between empty and full.
 */
export function machineReadout(step: PlanStep): MachineReadout {
  const hand = step.handCraft;
  // only the pseudo machines have no voltage tier to chip (`mc:*`, not a mteId: a machine of another mod carries the placeholder).
  const voltage = !hand && !isPseudoMachineId(machineKeyOf(step.machine));
  return {
    iconKey: machineIconKey(step.machine, hand),
    tier: voltage ? { name: tierText(step.machine.tier), slug: tierSlug(step.machine.tier) } : null,
    count: hand ? null : `×${step.count}${step.pool === undefined ? '' : ' shared'}`,
    power: hand || step.euPerTick === 0 ? null : `${formatNumber(step.euPerTick)} EU/t`,
    amps: !hand && step.oc !== undefined && step.oc.machineAmps > 1 ? `${step.oc.machineAmps}A` : null,
    busy: Number.isNaN(step.utilization) ? 0 : Math.min(1, Math.max(0, step.utilization)),
    busyText: formatPercent(step.utilization),
    high: step.utilization >= HIGH_BUSY,
  };
}

/** A chip's width (Phase 2 spec §7.2): its text at `CHIP_CHAR_WIDTH` a character and `CHIP_PADDING` each side. */
export function chipWidth(text: string): number {
  return text.length * CHIP_CHAR_WIDTH + 2 * CHIP_PADDING;
}

/** How long a readout box's busy track is: its width but the sides, the gap and the widest percentage at its end. */
export function busyTrack(node: Pick<FlowNode, 'width'>): number {
  return node.width - 2 * TEXT_LEFT - BUSY_GAP - textWidth(WIDEST_BUSY, TEXT_CHAR_WIDTH);
}

/** A rate of a good in the project's unit, in litres for a fluid. */
function goodRate(perSecond: number, per: 'min' | 'hour', key: StuffKey): string {
  return formatRate(perSecond, per, { fluid: isFluidKey(key) });
}

/** Under this many runs a second, a run rate reads as how often one run comes ("1 run every 373 days"). */
const FEWEST_RUNS_PER_SECOND = 0.01;

/** `0.4 runs/s`, or for a rare run how often it comes: `1 run every 373 days`. */
function runsText(perSecond: number): string {
  return perSecond > 0 && perSecond < FEWEST_RUNS_PER_SECOND ? `1 run every ${formatDuration(1 / perSecond)}` : `${formatNumber(perSecond)} runs/s`;
}

function ownedState(step: PlanStep): FlowNode['owned'] {
  if (step.owned > 0 && step.owned >= step.count) return 'all';
  return step.owned > 0 ? 'some' : 'none';
}

/** A row's ELK port: `<node id>|<side>|<key>`. */
export function portId(node: string, side: FlowRow['side'], key: StuffKey): string {
  return `${node}|${side}|${key}`;
}

function edgeId(fromPort: string, toPort: string): string {
  return `${fromPort}->${toPort}`;
}

/** The box of a supporting line: open, the group around its steps; collapsed, the one box standing for them. */
export function lineNodeId(key: StuffKey): string {
  return `line:${key}`;
}

function importId(key: StuffKey, consumer: string): string {
  return `import:${key}@${consumer}`;
}

function sinkId(key: StuffKey, producer: string): string {
  return `sink:${key}@${producer}`;
}

/**
 * The id of the arrow a plan flow is drawn as while its steps are not inside a collapsed line (the step panels light it
 * through the flow focus): a bought good comes from the import stub beside the step that takes it, a good left over goes
 * to the sink stub beside the step that makes it.
 */
export function flowEdgeId(f: Pick<PlanFlow, 'from' | 'to' | 'key'>): string {
  const from = f.from === RAW ? importId(f.key, f.to) : f.from;
  const to = f.to === SINK ? sinkId(f.key, f.from) : f.to;
  return edgeId(portId(from, 'out', f.key), portId(to, 'in', f.key));
}

/** Sums of `perSecond` by key for the flows `pick` selects. */
function ratesBy(flows: Plan['flows'], pick: (f: Plan['flows'][number]) => boolean): Map<StuffKey, number> {
  const rates = new Map<StuffKey, number>();
  for (const f of flows) if (pick(f)) rates.set(f.key, (rates.get(f.key) ?? 0) + f.perSecond);
  return rates;
}

/** Per-run amounts summed per key (a recipe may list one good in two slots). */
function perRun(products: PlanStep['inputs']): Map<StuffKey, number> {
  const amounts = new Map<StuffKey, number>();
  for (const p of products) amounts.set(p.key, (amounts.get(p.key) ?? 0) + p.amount);
  return amounts;
}

/** Each step's `avoid-unavoidable` warnings (Plan 8): the goods on the avoid list it uses as nothing at the tier avoids them. */
function unavoidableByStep(plan: Plan): Map<string, PlanWarning[]> {
  const byStep = new Map<string, PlanWarning[]>();
  for (const w of plan.warnings) {
    if (w.code !== 'avoid-unavoidable' || w.stepId === undefined) continue;
    const list = byStep.get(w.stepId);
    if (list === undefined) byStep.set(w.stepId, [w]);
    else list.push(w);
  }
  return byStep;
}

/**
 * Where a box's rows start: a card's below its head band, its extra lines and its avoid badge; a stub's below its caption band
 * (RUK-740 round 2). The ELK ports, the drawn rows and `fromElk`'s fallback all read it, so they move together.
 */
export function rowsTop(node: Pick<FlowNode, 'kind' | 'lines' | 'avoidBadge' | 'machine'>): number {
  return rowHasIcon(node) ? cardBodyTop(cardExtraLines(node)) : STUB_HEAD;   // a card's first tile line, a stub's one tile (RUK-740 round 2)
}

/**
 * The row line of a box's `i`-th row (RUK-741): a step's or collapsed line's inputs count down the left column and its
 * outputs down the right, on the same lines; a stub's single row is on line `i`.
 */
export function rowLine(node: Pick<FlowNode, 'kind' | 'rows'>, i: number): number {
  const row = node.rows[i];
  if (row === undefined || !rowHasIcon(node)) return i;
  return node.rows.slice(0, i).filter((r) => r.side === row.side).length;
}

/** How many row lines a box's rows fill: the taller of its two columns, or its rows' count for a stub. */
export function rowLines(node: Pick<FlowNode, 'kind' | 'rows'>): number {
  if (!rowHasIcon(node)) return node.rows.length;
  const inputs = node.rows.filter((r) => r.side === 'in').length;
  return Math.max(inputs, node.rows.length - inputs);
}

/** The middle of a box's `i`-th row, from the box's top: where that row's port sits, on its column's line. */
export function rowCentre(node: Pick<FlowNode, 'kind' | 'rows' | 'lines' | 'avoidBadge' | 'machine'>, i: number): number {
  return tileCentre(rowsTop(node), rowLine(node, i));   // the middle of the row's tile
}

/** The lines a card draws under its head band: a step's lines but its first (its readout says it), a line's lines, and the avoid badge. */
export function cardExtraLines(node: Pick<FlowNode, 'lines' | 'avoidBadge' | 'machine'>): number {
  const lines = node.machine === undefined ? node.lines.length : Math.max(0, node.lines.length - 1);
  return lines + (node.avoidBadge === undefined ? 0 : 1);
}

/** What a step's or a supporting line's card is sized from (card-model.ts): its inputs, its outputs, its power tile and its extra lines. */
export function cardShape(node: Pick<FlowNode, 'kind' | 'rows' | 'lines' | 'avoidBadge' | 'machine'>): CardShape {
  const inputs = node.rows.filter((r) => r.side === 'in').length;
  const { machine } = node;
  return {
    step: node.kind === FlowNodeKind.Step, inputs, outputs: node.rows.length - inputs,
    power: machine !== undefined && machine.count !== null && machine.power !== null,
    extraLines: cardExtraLines(node),
  };
}

/** Whether a box draws an icon beside each row: steps and collapsed lines; a stub's title already shows its one good. */
export function rowHasIcon(node: Pick<FlowNode, 'kind'>): boolean {
  return node.kind === FlowNodeKind.Step || node.kind === FlowNodeKind.Line;
}

/** A stub card's caption (RUK-740 round 2): what kind of box it is, with its row's words where they say more. */
export function stubCaption(node: Pick<FlowNode, 'kind' | 'rows'>): string {
  const words = node.rows[0]?.name ?? '';
  if (node.kind === FlowNodeKind.Import) return `Import · ${words}`;
  if (node.kind === FlowNodeKind.Missing) return `Missing · ${words}`;
  if (node.kind === FlowNodeKind.Sink) return 'Left over';
  if (node.kind === FlowNodeKind.Out) return 'Target';
  return words;
}

/** A row's rate as its box writes it, with the share behind its issue. */
export function rowRate(row: Pick<FlowRow, 'rate' | 'share'>): string {
  return row.share === undefined ? row.rate : `${row.rate} · ${row.share}`;
}

/** About how wide `text` is drawn at `charWidth` per character. */
export function textWidth(text: string, charWidth: number): number {
  return Math.ceil(text.length * charWidth);
}

/**
 * A good's name as a box writes it (RUK-741): at most `MAX_NAME_CHARS` characters, an ellipsis for the rest.
 */
export function shortName(name: string): string {
  return name.length <= MAX_NAME_CHARS ? name : `${name.slice(0, MAX_NAME_CHARS - 1).trimEnd()}…`;
}

/** A box's title as its box writes it: a step's machine and a collapsed line's are kept whole, a stub's material name is cut to 14. */
export function boxTitle(node: Pick<FlowNode, 'kind' | 'title'>): string {
  return node.kind === FlowNodeKind.Step || node.kind === FlowNodeKind.Line ? node.title : shortName(node.title);
}

/**
 * The room a row of `node` leaves for the good's name beside its rate; a box sized to its rows leaves each name room.
 * A two-column box's rows get one column each: half the room between the edges and the gap.
 */
export function rowNameRoom(node: Pick<FlowNode, 'kind' | 'width'>, row: Pick<FlowRow, 'rate' | 'share'>): number {
  const rate = textWidth(` ${rowRate(row)}`, TEXT_CHAR_WIDTH);
  if (!rowHasIcon(node)) return node.width - 2 * TEXT_LEFT - rate;
  return (node.width - 2 * TEXT_LEFT - COLUMN_GAP) / 2 - ICON_SPACE - rate;
}

/** What a row writes for its good: a step's or line's material is shortened to 14; a stub's words are kept whole. Both cut to the room. */
export function rowLabel(node: Pick<FlowNode, 'kind' | 'width'>, row: Pick<FlowRow, 'name' | 'rate' | 'share'>): string {
  const name = rowHasIcon(node) ? shortName(row.name) : row.name;
  return clipText(name, rowNameRoom(node, row), TEXT_CHAR_WIDTH);
}

/** `text` cut to fit `width` at `charWidth` per character, ending in "…" when cut (the full text is in the tooltip). */
export function clipText(text: string, width: number, charWidth: number): string {
  if (textWidth(text, charWidth) <= width) return text;
  return `${text.slice(0, Math.max(1, Math.floor(width / charWidth) - 1)).trimEnd()}…`;
}

/**
 * A box's size (fix spec §6.2): a step's or a supporting line's card from `cardGeometry`, a stub's small card from `card-model.ts`
 * (RUK-740 round 2). Both are fixed widths, no longer sized to their text.
 */
function sized(node: Omit<FlowNode, 'width' | 'height'>): FlowNode {
  if (rowHasIcon(node)) {
    const card = cardGeometry(cardShape(node));   // a step's or a line's card has a fixed width (RUK-740 round 2)
    return { ...node, width: card.width, height: card.height };
  }
  return { ...node, width: STUB_WIDTH, height: STUB_HEIGHT };   // a stub's small card
}

/** "3 machines", "1 machine"; with `shared`, "3 shared machines", "1 shared machine". */
function machinesText(n: number, shared = false): string {
  const kind = shared ? 'shared machine' : 'machine';
  return n === 1 ? `1 ${kind}` : `${n} ${kind}s`;
}

/**
 * A step box's lines (fix spec §6.2): tier, EU/t, machines and how busy, or "by hand"; what it supplies; what is owned;
 * a farm step's words (`PlanStep.farm.text`, add-on 17: what it plants and holds). A step whose machines a sharing pool
 * shares with other steps (`PlanStep.pool`, plan 12) has "shared" machines.
 */
function stepLines(step: PlanStep, nameOf: (key: StuffKey) => string): string[] {
  const busy = `${formatPercent(step.utilization)} busy`;
  const machines = machinesText(step.count, step.pool !== undefined);
  // A hand step has no machine, no tier and no power: only how much of a person's time it takes.
  const lines = [step.handCraft ? `by hand · ${busy}` : `${tierText(step.machine.tier)} · ${step.euPerTick} EU/t · ${machines} · ${busy}`];
  if (step.supply !== undefined) lines.push(`supplies ${nameOf(step.supply)}`);
  if (step.owned > 0) lines.push(`${step.owned} owned`);
  if (step.farm !== undefined) lines.push(step.farm.text);
  return lines;
}

/**
 * What each raw good's import is, in words (fix spec §6.2), as the flow's import stubs and the step panel say it: the
 * kind of import of what the line buys (`LEAF_WORD`; "bought" beside a supply for a bought row without a kind), and
 * `from <names>` for what it takes from farms the group runs and other projects (`RawInput.from`, rows of their own;
 * add-on 17), the bought kind first when it is both. A good the line only buys without a kind has none (the flow says
 * "import").
 */
export function importWords(plan: Plan): Map<StuffKey, string> {
  const bought = new Map<StuffKey, LeafClass | undefined>();
  const from = new Map<StuffKey, string[]>();
  for (const r of plan.rawInputs) {
    if (r.from === undefined) {
      bought.set(r.key, r.leafClass);
      continue;
    }
    const names = from.get(r.key);
    if (names === undefined) from.set(r.key, [r.from.name]);
    else if (!names.includes(r.from.name)) names.push(r.from.name);
  }
  const words = new Map<StuffKey, string>();
  for (const [key, leaf] of bought) if (leaf !== undefined) words.set(key, LEAF_WORD[leaf]);
  for (const [key, names] of from) {
    const supplied = `from ${joinNames(names)}`;
    if (!bought.has(key)) words.set(key, supplied);
    else words.set(key, `${words.get(key) ?? 'bought'} + ${supplied}`);
  }
  return words;
}

/** The kind of leaf of each good the line buys (its row without `from`), for the import stubs' `leaf-<class>`. */
function boughtLeaves(plan: Plan): Map<StuffKey, LeafClass> {
  const leaves = new Map<StuffKey, LeafClass>();
  for (const r of plan.rawInputs) if (r.from === undefined && r.leafClass !== undefined) leaves.set(r.key, r.leafClass);
  return leaves;
}

/** Where a step's and a stub's words come from, and how the plan's issues mark its rows. */
interface RowContext {
  index: PlanIndex;
  nameOf(key: StuffKey): string;
  rateOf(perSecond: number, key: StuffKey): string;
  /** `<step id>|<key>` → the orphan or short issue of that input. */
  inputIssues: ReadonlyMap<string, PlanIssue>;
  /** `<step id>|<key>` → the multi-producer or bought-and-made issue of that output, and the step's share of it. */
  outputIssues: ReadonlyMap<string, { code: PlanIssueCode; share?: number }>;
}

/**
 * A step's rows: what flows in (an input it needs, at what it needs; a good that only flows in, at its flow) and what it
 * makes, net of what it takes back of the same good, as flows are (balance.ts); a good it takes and hands back in full
 * has no row. Outputs come main first.
 */
function stepRows(step: PlanStep, ctx: RowContext): FlowRow[] {
  const takes = perRun(step.inputs);
  const makes = perRun(step.outputs);
  const rows: FlowRow[] = [];
  for (const [key, port] of ctx.index.inputs.get(step.id) ?? []) {
    const perSecond = port.needPerSecond > 0 ? port.needPerSecond : port.perSecond;
    if (!(perSecond > 0)) continue;
    const row: FlowRow = { side: 'in', key, port: portId(step.id, 'in', key), name: ctx.nameOf(key), rate: ctx.rateOf(perSecond, key), perSecond };
    const issue = ctx.inputIssues.get(`${step.id}|${key}`);
    if (issue !== undefined) {
      row.issue = issue.code;
      if (issue.code === 'short-input' && port.needPerSecond > 0) row.share = formatPercent(port.perSecond / port.needPerSecond);
    }
    rows.push(row);
  }
  const outs: FlowRow[] = [];
  for (const [key, port] of ctx.index.outputs.get(step.id) ?? []) {
    const made = Math.max(0, (makes.get(key) ?? 0) - (takes.get(key) ?? 0)) * step.runsPerSecond;
    const perSecond = made > 0 ? made : port.perSecond;
    if (!(perSecond > 0)) continue;
    const row: FlowRow = { side: 'out', key, port: portId(step.id, 'out', key), name: ctx.nameOf(key), rate: ctx.rateOf(perSecond, key), perSecond };
    if (key === step.mainOutput) row.main = true;
    const issue = ctx.outputIssues.get(`${step.id}|${key}`);
    if (issue !== undefined) {
      row.issue = issue.code;
      if (issue.share !== undefined) row.share = formatPercent(issue.share);
    }
    outs.push(row);
  }
  return [...rows, ...outs.sort((a, b) => Number(b.main === true) - Number(a.main === true))];
}

/** A stub on its way to becoming a box: what it is, its good, how much flows through it and where it sits. */
interface Stub { kind: typeof FlowNodeKind.Import | typeof FlowNodeKind.Missing | typeof FlowNodeKind.Sink; key: StuffKey; perSecond: number; group?: string; leaf?: LeafClass; issue?: PlanIssueCode }

/** An arrow before its words: its ends, its good and how much flows. */
type Arrow = Omit<FlowEdge, 'name' | 'rate' | 'label' | 'title' | 'route'>;

/** A box before its size. */
type Unsized = Omit<FlowNode, 'width' | 'height'>;

/** The steps of one supporting line (fix spec R6) and its material's name. */
interface SupportingLine { name: string; steps: PlanStep[] }

/** What the parts of `flowGraph` share: the plan's words and rates, where each step is drawn, what does not add up where. */
interface GraphContext extends RowContext {
  plan: Plan;
  stepById: ReadonlyMap<string, PlanStep>;
  /** Supporting lines in the order of their first step. */
  lines: ReadonlyMap<StuffKey, SupportingLine>;
  collapsed: ReadonlySet<StuffKey>;
  /** Of a good both bought and made, the share bought. */
  boughtShare: ReadonlyMap<StuffKey, number>;
  /** What each raw good's import is, in words (`importWords`). */
  imports: ReadonlyMap<StuffKey, string>;
}

/** The supporting lines of a plan, in the order of their first step. */
function supportingLines(plan: Plan): Map<StuffKey, SupportingLine> {
  const lines = new Map<StuffKey, SupportingLine>();
  for (const step of plan.steps) {
    if (step.line === undefined) continue;
    const line = lines.get(step.line.key);
    if (line === undefined) lines.set(step.line.key, { name: step.line.name, steps: [step] });
    else line.steps.push(step);
  }
  return lines;
}

/** The plan's integrity issues by the row they show on: a consumer's input, a producer's output, a bought good. */
function issuesByRow(index: PlanIndex): Pick<GraphContext, 'inputIssues' | 'outputIssues' | 'boughtShare'> {
  const inputIssues = new Map<string, PlanIssue>();
  const outputIssues = new Map<string, { code: PlanIssueCode; share?: number }>();
  const boughtShare = new Map<StuffKey, number>();
  for (const issue of index.issues) {
    if (issue.code === 'orphan-input' || issue.code === 'short-input') {
      if (issue.stepId !== undefined) inputIssues.set(`${issue.stepId}|${issue.key}`, issue);
      continue;
    }
    if (issue.code === 'bought-and-made') boughtShare.set(issue.key, issue.share?.[0] ?? 0);
    (issue.stepIds ?? []).forEach((id, i) => {
      const at = `${id}|${issue.key}`;
      // A good made two ways and bought as well: the row says who makes how much.
      if (issue.code === 'multi-producer') outputIssues.set(at, { code: issue.code, share: issue.share?.[i] ?? 0 });
      else if (!outputIssues.has(at)) outputIssues.set(at, { code: issue.code });
    });
  }
  return { inputIssues, outputIssues, boughtShare };
}

/** The box a step is drawn in: its own, or its collapsed line's. */
function boxOf(ctx: GraphContext, stepId: string): string {
  const line = ctx.stepById.get(stepId)?.line;
  return line !== undefined && ctx.collapsed.has(line.key) ? lineNodeId(line.key) : stepId;
}

/** The open supporting line whose group holds a step's box and the stubs beside it. */
function groupOf(ctx: GraphContext, stepId: string): string | undefined {
  const line = ctx.stepById.get(stepId)?.line;
  return line !== undefined && !ctx.collapsed.has(line.key) ? lineNodeId(line.key) : undefined;
}

/** A step's box: its machine and its readout (Phase 2 spec §7.2), its line, its rows, and the badge of the avoided goods it cannot do without. */
function stepBox(ctx: GraphContext, step: PlanStep, unavoidable: readonly PlanWarning[] | undefined): Unsized {
  const key = step.mainOutput ?? null;
  const box: Unsized = {
    id: step.id, kind: FlowNodeKind.Step, key, title: step.machine.name, lines: stepLines(step, ctx.nameOf), owned: ownedState(step), rows: stepRows(step, ctx),
    machine: machineReadout(step),
  };
  if (key !== null) box.keyName = ctx.nameOf(key);
  const group = groupOf(ctx, step.id);
  if (group !== undefined) box.group = group;
  if (unavoidable !== undefined) {
    const goods = [...new Set(unavoidable.flatMap((w) => (w.key === undefined ? [] : [ctx.nameOf(w.key)])))];
    box.avoidBadge = { text: `⚠ uses avoided ${goods.join(', ')}`, warnings: unavoidable.map((w) => w.text) };
  }
  return box;
}

/**
 * The arrows of the plan's flows between the boxes they are drawn in, and the stubs at their ends: an import stub beside
 * each box that takes a bought good, a sink for each good a box leaves over (laid in the band at the bottom, no group),
 * a stub into each input nothing supplies or supplies short (carrying what is missing). Flows between one pair of ports add up (a collapsed line's);
 * a flow inside a collapsed line is not drawn. With `importsInOneColumn` no import stub sits in a group.
 */
function arrowsAndStubs(ctx: GraphContext, importsInOneColumn: boolean): { arrows: Map<string, Arrow>; stubs: Map<string, Stub> } {
  const arrows = new Map<string, Arrow>();
  const stubs = new Map<string, Stub>();
  const leafOf = boughtLeaves(ctx.plan);
  const addArrow = (from: string, to: string, key: StuffKey, perSecond: number): void => {
    const fromPort = portId(from, 'out', key);
    const toPort = portId(to, 'in', key);
    const id = edgeId(fromPort, toPort);
    const arrow = arrows.get(id);
    if (arrow === undefined) arrows.set(id, { id, from, to, key, fromPort, toPort, perSecond });
    else arrow.perSecond += perSecond;
  };
  const addStub = (id: string, stub: Stub, group: string | undefined): void => {
    const known = stubs.get(id);
    if (known === undefined) {
      stubs.set(id, group === undefined ? stub : { ...stub, group });
      return;
    }
    known.perSecond += stub.perSecond;
    if (known.issue !== stub.issue) known.issue = 'short-input';   // an input of a collapsed line short at one step, missing at another
  };
  for (const f of ctx.plan.flows) {
    if (!(f.perSecond > 0)) continue;
    if (f.from === RAW) {
      if (f.to === SINK) continue;
      const consumer = f.to === OUT ? OUT : boxOf(ctx, f.to);
      const id = importId(f.key, consumer);
      const leaf = leafOf.get(f.key);
      addStub(id, { kind: FlowNodeKind.Import, key: f.key, perSecond: f.perSecond, ...(leaf === undefined ? {} : { leaf }) },
        f.to === OUT || importsInOneColumn ? undefined : groupOf(ctx, f.to));
      addArrow(id, consumer, f.key, f.perSecond);
    } else if (f.to === SINK) {
      const producer = boxOf(ctx, f.from);
      const id = sinkId(f.key, producer);
      addStub(id, { kind: FlowNodeKind.Sink, key: f.key, perSecond: f.perSecond }, undefined);
      addArrow(producer, id, f.key, f.perSecond);
    } else {
      const from = boxOf(ctx, f.from);
      const to = f.to === OUT ? OUT : boxOf(ctx, f.to);
      if (from !== to) addArrow(from, to, f.key, f.perSecond);
    }
  }
  for (const issue of ctx.index.issues) {
    if ((issue.code !== 'orphan-input' && issue.code !== 'short-input') || issue.stepId === undefined) continue;
    const consumer = boxOf(ctx, issue.stepId);
    const id = `missing:${issue.key}@${consumer}`;
    const missing = Math.max(0, (issue.needPerSecond ?? 0) - (issue.gotPerSecond ?? 0));
    addStub(id, { kind: FlowNodeKind.Missing, key: issue.key, perSecond: missing, issue: issue.code }, groupOf(ctx, issue.stepId));
    addArrow(id, consumer, issue.key, missing);
  }
  return { arrows, stubs };
}

/**
 * A stub's box: titled by its good, with one row: what an import is (`importWords`: its kind, where a supply comes from;
 * and the share bought of a good also made), "no source in the plan" or "short" with what is missing, or "left over".
 */
function stubBox(ctx: GraphContext, id: string, stub: Stub): Unsized {
  const base = { key: stub.key, rate: ctx.rateOf(stub.perSecond, stub.key), perSecond: stub.perSecond };
  let row: FlowRow;
  if (stub.kind === FlowNodeKind.Import) {
    row = { ...base, side: 'out', port: portId(id, 'out', stub.key), name: ctx.imports.get(stub.key) ?? 'import' };
    const bought = ctx.boughtShare.get(stub.key);
    if (bought !== undefined) {
      row.issue = 'bought-and-made';
      row.share = formatPercent(bought);
    }
  } else if (stub.kind === FlowNodeKind.Missing) {
    const orphan = stub.issue === 'orphan-input';
    row = { ...base, side: 'out', port: portId(id, 'out', stub.key), name: orphan ? 'no source in the plan' : 'short', issue: orphan ? 'orphan-input' : 'short-input' };
  } else {
    row = { ...base, side: 'in', port: portId(id, 'in', stub.key), name: 'left over' };
  }
  const box: Unsized = { id, kind: stub.kind, key: stub.key, title: ctx.nameOf(stub.key), lines: [], owned: 'none', rows: [row], keyName: ctx.nameOf(stub.key) };
  if (stub.leaf !== undefined) box.leaf = stub.leaf;
  if (stub.group !== undefined) box.group = stub.group;
  return box;
}

/**
 * A collapsed supporting line's box: "<name> line", how many steps and machines it stands for, and a row per good
 * crossing its edge (its own material first, then in the order its steps list them), marked as its steps' rows are.
 */
function lineBox(ctx: GraphContext, key: StuffKey, arrows: ReadonlyMap<string, Arrow>): Unsized {
  const line = ctx.lines.get(key) as SupportingLine;
  const id = lineNodeId(key);
  const ins = new Map<StuffKey, number>();
  const outs = new Map<StuffKey, number>();
  for (const a of arrows.values()) {
    if (a.to === id) ins.set(a.key, (ins.get(a.key) ?? 0) + a.perSecond);
    if (a.from === id) outs.set(a.key, (outs.get(a.key) ?? 0) + a.perSecond);
  }
  const order = new Map<StuffKey, number>();
  for (const step of line.steps) for (const p of [...step.inputs, ...step.outputs]) if (!order.has(p.key)) order.set(p.key, order.size);
  const ranked = (goods: Map<StuffKey, number>): Array<[StuffKey, number]> => [...goods].sort(([a], [b]) =>
    Number(b === key) - Number(a === key) || (order.get(a) ?? order.size) - (order.get(b) ?? order.size) || byString(a, b));
  const row = (side: FlowRow['side'], good: StuffKey, perSecond: number): FlowRow => {
    const r: FlowRow = { side, key: good, port: portId(id, side, good), name: ctx.nameOf(good), rate: ctx.rateOf(perSecond, good), perSecond };
    if (side === 'out' && good === key) r.main = true;
    const issues = side === 'in' ? ctx.inputIssues : ctx.outputIssues;
    const issue = line.steps.map((step) => issues.get(`${step.id}|${good}`)).find((i) => i !== undefined);
    if (issue !== undefined) r.issue = issue.code;
    return r;
  };
  let machines = 0;
  for (const step of line.steps) machines += step.count;
  return {
    id, kind: FlowNodeKind.Line, key, title: `${line.name} line`, owned: 'none', keyName: ctx.nameOf(key),
    lines: [`${line.steps.length === 1 ? '1 step' : `${line.steps.length} steps`} · ${machinesText(machines)}`],
    rows: [...ranked(ins).map(([good, perSecond]) => row('in', good, perSecond)), ...ranked(outs).map(([good, perSecond]) => row('out', good, perSecond))],
  };
}

/** The target's box `out`: what the plan says it makes (a plan from before `Plan.target`: what flows into `out`, first by key). */
function targetBox(ctx: GraphContext): Unsized | undefined {
  const { plan } = ctx;
  const target = plan.target ?? [...ratesBy(plan.flows, (f) => f.to === OUT).keys()].sort(byString)[0];
  if (target === undefined) return undefined;
  let perSecond = 0;
  for (const f of plan.flows) if (f.to === OUT && f.key === target) perSecond += f.perSecond;
  return {
    id: OUT, kind: FlowNodeKind.Out, key: target, title: ctx.nameOf(target), lines: [], owned: 'none', keyName: ctx.nameOf(target),
    rows: [{ side: 'in', key: target, port: portId(OUT, 'in', target), name: 'target', rate: ctx.rateOf(perSecond, target), perSecond }],
  };
}

/**
 * The arrows with a row at both ends (a flow to a step the plan does not list would break the layout), sorted by id,
 * each with its good's name and rate, the rate as its label where a port at either end has other arrows, its route
 * "From → To", and its title "name · rate · From → To" (its accessible name; the three are its tooltip's lines).
 */
function finishArrows(ctx: GraphContext, arrows: Iterable<Arrow>, nodes: readonly FlowNode[]): FlowEdge[] {
  const ports = new Set(nodes.flatMap((n) => n.rows.map((r) => r.port)));
  const kept = [...arrows].filter((a) => ports.has(a.fromPort) && ports.has(a.toPort));
  const atPort = new Map<string, number>();
  for (const a of kept) for (const port of [a.fromPort, a.toPort]) atPort.set(port, (atPort.get(port) ?? 0) + 1);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  /** How an arrow's route names one of its ends. */
  const endWords = (id: string): string => {
    const node = byId.get(id);
    switch (node?.kind) {
      case FlowNodeKind.Step: {
        const main = ctx.stepById.get(id)?.mainOutput;
        return main === undefined ? node.title : `${node.title} (${ctx.nameOf(main)})`;
      }
      case FlowNodeKind.Import: {
        const words = ctx.imports.get(node.key ?? '');
        return words === undefined ? 'import' : `import (${words})`;
      }
      case FlowNodeKind.Missing: return node.rows[0]?.name ?? 'no source in the plan';
      case FlowNodeKind.Sink: return 'left over';
      case FlowNodeKind.Out: return 'the target';
      default: return node?.title ?? id;
    }
  };
  return kept.map((a): FlowEdge => {
    const name = ctx.nameOf(a.key);
    const rate = ctx.rateOf(a.perSecond, a.key);
    const route = `${endWords(a.from)} → ${endWords(a.to)}`;
    const edge: FlowEdge = { ...a, name, rate, title: `${name} · ${rate} · ${route}`, route };
    if ((atPort.get(a.fromPort) ?? 0) > 1 || (atPort.get(a.toPort) ?? 0) > 1) edge.label = rate;
    return edge;
  }).sort((a, b) => byString(a.id, b.id));
}

/** The open supporting lines that hold a box, each with the boxes it holds, sorted by id. */
function openGroups(ctx: GraphContext, nodes: readonly FlowNode[]): FlowGroup[] {
  const groups: FlowGroup[] = [];
  for (const [key, line] of ctx.lines) {
    if (ctx.collapsed.has(key)) continue;
    const id = lineNodeId(key);
    const members = nodes.filter((n) => n.group === id).map((n) => n.id);
    if (members.length > 0) groups.push({ id, key, title: `${line.name} line`, nodes: members });
  }
  return groups.sort((a, b) => byString(a.id, b.id));
}

/**
 * The boxes and arrows of a plan (fix spec §6.2), sorted by id so the layout never depends on the plan's order:
 * - a box per step titled by its machine, with its line (tier, EU/t, machines, how busy), what it supplies, what is owned,
 *   and a row per good it takes and makes; a step that uses goods on the avoid list gets a badge naming them; its machine
 *   readout, which its head draws in place of that first line (Phase 2 spec §7);
 * - an import stub `import:<key>@<step>` beside each step that takes a bought good, named by its kind of import;
 * - a stub `missing:<key>@<step>` into each input nothing supplies ("no source in the plan") or supplies short ("short");
 * - a stub `sink:<key>@<step>` for each good a box leaves over, laid in the band at the bottom;
 * - the target `out`, `Plan.target` (else what flows into `out`, for a plan from before that field);
 * - supporting lines (`PlanStep.line`): open, a group `line:<key>` around their steps and those steps' stubs; collapsed
 *   (`collapsedLines`), one box `line:<key>` whose rows are the goods crossing its edge, its own material first;
 * - an arrow per flow, port to port, labelled with its rate only where a port has two or more arrows.
 * `importsInOneColumn` keeps import stubs out of the groups so ELK can put them all in the first column.
 */
export function flowGraph(
  plan: Plan, per: 'min' | 'hour', opts: { collapsedLines?: ReadonlySet<StuffKey>; importsInOneColumn?: boolean } = {},
): FlowGraph {
  const index = indexPlan(plan);
  const lines = supportingLines(plan);
  const ctx: GraphContext = {
    plan, index, lines, stepById: new Map(plan.steps.map((s) => [s.id, s])),
    collapsed: new Set([...(opts.collapsedLines ?? [])].filter((key) => lines.has(key))),
    nameOf: (key) => plan.names?.[key] ?? key,
    rateOf: (perSecond, key) => goodRate(perSecond, per, key),
    ...issuesByRow(index),
    imports: importWords(plan),
  };
  const importsInOneColumn = opts.importsInOneColumn === true;
  const unavoidable = unavoidableByStep(plan);
  const boxes = plan.steps.filter((s) => boxOf(ctx, s.id) === s.id).map((s) => stepBox(ctx, s, unavoidable.get(s.id)));
  const { arrows, stubs } = arrowsAndStubs(ctx, importsInOneColumn);
  for (const [id, stub] of stubs) boxes.push(stubBox(ctx, id, stub));
  for (const key of ctx.collapsed) boxes.push(lineBox(ctx, key, arrows));
  const target = targetBox(ctx);
  if (target !== undefined) boxes.push(target);
  const nodes = boxes.map(sized).sort((a, b) => byString(a.id, b.id));
  return { nodes, edges: finishArrows(ctx, arrows.values(), nodes), groups: openGroups(ctx, nodes), importsInOneColumn };
}

/**
 * The supporting lines drawn collapsed: those the group closed, and, in a plan of more than 25 steps, every line the
 * group has not opened (`toggled`: line key → open).
 */
export function collapsedLines(plan: Plan, toggled: ReadonlyMap<StuffKey, boolean>): Set<StuffKey> {
  const closedFirst = plan.steps.length > LINE_COLLAPSE_STEPS;
  const keys = [...new Set(plan.steps.flatMap((s) => (s.line === undefined ? [] : [s.line.key])))].sort(byString);
  return new Set(keys.filter((key) => !(toggled.get(key) ?? !closedFirst)));
}

/**
 * The ELK graph (web-stack §7, fix spec §6.2): every row a port fixed on its box's edge, centred on the row
 * (`FIXED_POS`), so arrows run port to port; steps aligned left in their layer, so the import stub ELK puts in the layer
 * before (aligned right there, as it has only outgoing arrows) sits next to its step; imports in the first layer only
 * with `importsInOneColumn`, the target in the last; an open supporting line a compound node holding its boxes
 * (`INCLUDE_CHILDREN`); depth-first cycle breaking; boxes and arrows in id order. An arrow's rate label sits at the end
 * whose port has the other arrows: a centre label would get a layer of its own and push the stub away from its step.
 * Sink nodes and edges whose `to` is a sink are left out; `placeLeftOvers` positions them after ELK.
 */
export function toElk(g: { nodes: FlowNode[]; edges: FlowEdge[]; groups?: FlowGroup[]; importsInOneColumn?: boolean }): ElkNode {
  const arrows = new Map<string, number>();
  for (const e of g.edges) for (const port of [e.fromPort, e.toPort]) arrows.set(port, (arrows.get(port) ?? 0) + 1);
  const groups = g.groups ?? [];
  const groupIds = new Set(groups.map((grp) => grp.id));
  const sinkIds = new Set(g.nodes.filter((n) => n.kind === FlowNodeKind.Sink).map((n) => n.id));
  const inside = new Map<string, ElkNode[]>();
  const top: ElkNode[] = [];
  for (const n of g.nodes) {
    if (n.kind === FlowNodeKind.Sink) continue;
    const layoutOptions: Record<string, string> = { 'elk.portConstraints': 'FIXED_POS' };
    if (n.kind === FlowNodeKind.Step || n.kind === FlowNodeKind.Line) layoutOptions['elk.alignment'] = 'LEFT';
    if (n.kind === FlowNodeKind.Import && g.importsInOneColumn === true) layoutOptions[LAYER_CONSTRAINT] = 'FIRST';
    if (n.kind === FlowNodeKind.Out) layoutOptions[LAYER_CONSTRAINT] = 'LAST';
    const ports = n.rows.map((r, i): ElkPort => ({
      id: r.port, width: PORT_SIZE, height: PORT_SIZE, x: r.side === 'in' ? -PORT_SIZE : n.width, y: rowCentre(n, i) - PORT_SIZE / 2,
      layoutOptions: { 'elk.port.side': r.side === 'in' ? 'WEST' : 'EAST' },
    }));
    const child: ElkNode = { id: n.id, width: n.width, height: n.height, ports, layoutOptions };
    if (n.group !== undefined && groupIds.has(n.group)) {
      const list = inside.get(n.group);
      if (list === undefined) inside.set(n.group, [child]);
      else list.push(child);
    } else {
      top.push(child);
    }
  }
  for (const grp of groups) top.push({ id: grp.id, layoutOptions: { 'elk.padding': GROUP_PADDING }, children: inside.get(grp.id) ?? [] });
  top.sort((a, b) => byString(a.id, b.id));
  const edges = g.edges.filter((e) => !sinkIds.has(e.to)).map((e): ElkExtendedEdge => {
    const edge: ElkExtendedEdge = { id: e.id, sources: [e.fromPort], targets: [e.toPort] };
    if (e.label !== undefined) {
      edge.labels = [{
        id: `${e.id}#label`, text: e.label, width: labelWidth(e.label), height: LABEL_HEIGHT,
        layoutOptions: { 'elk.edgeLabels.placement': (arrows.get(e.toPort) ?? 0) > 1 ? 'HEAD' : 'TAIL' },
      }];
    }
    return edge;
  });
  return { id: 'root', layoutOptions: { ...LAYOUT_OPTIONS }, children: top, edges };
}

/**
 * The laid-out picture in diagram coordinates: box positions (ELK places a child relative to its parent), each arrow as
 * the start, bend and end points of its first section and its label's box and centre (both relative to the arrow's
 * container), and the open supporting lines' boxes. An arrow ELK did not route runs straight from its row to its row.
 * After ELK's placement, `placeLeftOvers` positions sink nodes in the left-over band.
 */
export function fromElk(g: { nodes: FlowNode[]; edges: FlowEdge[]; groups?: FlowGroup[] }, laid: ElkNode): FlowLayout {
  const placed = new Map<string, Box>();
  const routed = new Map<string, ElkExtendedEdge>();
  const walk = (n: ElkNode, dx: number, dy: number): void => {
    for (const e of n.edges ?? []) routed.set(e.id, e);
    for (const c of n.children ?? []) {
      const at = { x: dx + (c.x ?? 0), y: dy + (c.y ?? 0), width: c.width ?? 0, height: c.height ?? 0 };
      placed.set(c.id, at);
      walk(c, at.x, at.y);
    }
  };
  walk(laid, 0, 0);
  const nodes = g.nodes.map((n) => ({ ...n, x: placed.get(n.id)?.x ?? 0, y: placed.get(n.id)?.y ?? 0 }));
  const at = new Map(nodes.map((n) => [n.id, n]));
  /** Where a row's port is in the diagram. */
  const portAt = (nodeId: string, port: string): [number, number] | undefined => {
    const n = at.get(nodeId);
    const i = n?.rows.findIndex((r) => r.port === port) ?? -1;
    if (n === undefined || i < 0) return undefined;
    return [n.rows[i]?.side === 'in' ? n.x : n.x + n.width, n.y + rowCentre(n, i)];
  };
  const edges = g.edges.map((e): FlowLayout['edges'][number] => {
    const laidEdge = routed.get(e.id);
    const container = laidEdge?.container;
    const origin = container === undefined || container === laid.id ? { x: 0, y: 0 } : placed.get(container) ?? { x: 0, y: 0 };
    const section = laidEdge?.sections?.[0];
    let points: Array<[number, number]>;
    if (section !== undefined) {
      points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map((p): [number, number] => [origin.x + p.x, origin.y + p.y]);
    } else {
      const a = portAt(e.from, e.fromPort);
      const b = portAt(e.to, e.toPort);
      points = a === undefined || b === undefined ? [] : [a, b];
    }
    const edge: FlowLayout['edges'][number] = { ...e, points };
    const label = laidEdge?.labels?.[0];
    if (label?.x !== undefined && label.y !== undefined) {
      const box = { x: origin.x + label.x, y: origin.y + label.y, width: label.width ?? 0, height: label.height ?? 0 };
      edge.labelBox = box;
      edge.labelAt = [box.x + box.width / 2, box.y + box.height / 2];
    }
    return edge;
  });
  const groups = (g.groups ?? []).map((grp) => ({ ...grp, ...(placed.get(grp.id) ?? { x: 0, y: 0, width: 0, height: 0 }) }));
  const width = laid.width ?? Math.max(0, ...nodes.map((n) => n.x + n.width));
  const height = laid.height ?? Math.max(0, ...nodes.map((n) => n.y + n.height));
  return placeLeftOvers({ width, height, nodes, edges, groups });
}

/**
 * Place sink (left-over) nodes in one band below the rest of the diagram (RUK-740).
 * Computes the bottom of all non-sink boxes/groups, lays sinks left-to-right in a frame,
 * and routes each sink's arrow as a 6-point polyline: drop from maker, lane, approach.
 * Returns `layout` unchanged when there are no sinks.
 */
function placeLeftOvers(layout: FlowLayout): FlowLayout {
  const sinks = layout.nodes.filter((n) => n.kind === FlowNodeKind.Sink);
  if (sinks.length === 0) return layout;

  const rest = layout.nodes.filter((n) => n.kind !== FlowNodeKind.Sink);
  const bottom = Math.max(
    0,
    ...rest.map((n) => n.y + n.height),
    ...layout.groups.map((g) => g.y + g.height),
  );

  // Compute start points for each sink
  const starts = new Map<string, [number, number]>();
  for (const s of sinks) {
    const e = layout.edges.find((ed) => ed.to === s.id);
    const p = e !== undefined ? layout.nodes.find((n) => n.id === e.from) : undefined;
    if (e === undefined || p === undefined) {
      starts.set(s.id, [0, bottom]);
    } else {
      const i = p.rows.findIndex((r) => r.port === e.fromPort);
      starts.set(s.id, [p.x + p.width + PORT_SIZE, p.y + (i >= 0 ? rowCentre(p, i) : 0)]);
    }
  }

  // Sort sinks by start[0], then start[1], then id
  const sorted = [...sinks].sort((a, b) => {
    const sa = starts.get(a.id)!;
    const sb = starts.get(b.id)!;
    return sa[0] - sb[0] || sa[1] - sb[1] || byString(a.id, b.id);
  });

  const n = sorted.length;

  // Compute frame
  const frameY = bottom + LEFT_OVER_GAP + LANE_STEP * n + 8;
  const frame = { x: 0, y: frameY, width: 0, height: 0 };

  // Place sinks in one row, left to right
  const sinkPos = new Map<string, { x: number; y: number }>();
  let prevX = 0;
  let prevW = 0;
  let maxH = 0;
  for (let k = 0; k < n; k++) {
    const s = sorted[k]!;
    const x = k === 0 ? LEFT_OVER_PAD + APPROACH : prevX + prevW + LEFT_OVER_SPACING;
    const y = frame.y + LEFT_OVER_TITLE;
    sinkPos.set(s.id, { x, y });
    prevX = x;
    prevW = s.width;
    if (s.height > maxH) maxH = s.height;
  }

  // wide enough for its title too, so a band of one narrow box never cuts "Left over: not used in this line" short
  frame.width = Math.max(prevX + prevW + LEFT_OVER_PAD, leftOverTitleWidth());
  frame.height = LEFT_OVER_TITLE + maxH + LEFT_OVER_PAD;

  // Compute dropX for each sink: clear of every box, and of every rate label on its way down (RUK-817), so a pipe never
  // hides the first digits of a label. A sink's own arrow, when it has a label, gets a box just right of its drop, above
  // its lane, where only drops and lanes run.
  const labels: Box[] = layout.edges.flatMap((e) => (e.labelBox === undefined ? [] : [e.labelBox]));
  const dropXs = new Map<string, number>();
  const sinkLabels = new Map<string, Box>();
  for (let k = 0; k < n; k++) {
    const s = sorted[k]!;
    const start = starts.get(s.id)!;
    const laneY = bottom + LEFT_OVER_GAP + LANE_STEP * k;
    let dropX = start[0] + DROP_GAP + DROP_STEP * (k % 4);
    for (let iter = 0; iter < rest.length + labels.length; iter++) {
      const b = rest.find((bx) => bx.x - 4 <= dropX && dropX <= bx.x + bx.width + 4 && bx.y + bx.height > start[1] && bx.y < bottom)
        ?? labels.find((l) => l.x - 4 <= dropX && dropX <= l.x + l.width + 4 && l.y + l.height > start[1] && l.y < laneY);
      if (b === undefined) break;
      dropX = b.x + b.width + DROP_GAP;
    }
    dropXs.set(s.id, dropX);
    const label = layout.edges.find((ed) => ed.to === s.id)?.label;
    if (label !== undefined) {
      const box = { x: dropX + DROP_LABEL_GAP, y: laneY - DROP_LABEL_GAP - LABEL_HEIGHT, width: labelWidth(label), height: LABEL_HEIGHT };
      sinkLabels.set(s.id, box);
      labels.push(box);
    }
  }

  // Build new nodes (sinks at their new positions)
  const newNodes = layout.nodes.map((n) => {
    const pos = sinkPos.get(n.id);
    return pos !== undefined ? { ...n, x: pos.x, y: pos.y } : n;
  });

  // Build new edges (sinks get 6-point arrows)
  const newEdges = layout.edges.map((e) => {
    const k = sorted.findIndex((s) => s.id === e.to);
    if (k < 0) return e;
    const s = sorted[k]!;
    const start = starts.get(s.id)!;
    const dropX = dropXs.get(s.id)!;
    const laneY = bottom + LEFT_OVER_GAP + LANE_STEP * k;
    const newS = newNodes.find((n) => n.id === s.id)!;
    const end: [number, number] = [newS.x - PORT_SIZE, newS.y + rowCentre(newS, 0)];
    const points: Array<[number, number]> = [
      start,
      [dropX, start[1]],
      [dropX, laneY],
      [end[0] - APPROACH, laneY],
      [end[0] - APPROACH, end[1]],
      end,
    ];
    const { labelAt: _la, labelBox: _lb, ...rest2 } = e as typeof e & { labelAt?: [number, number]; labelBox?: Box };
    const box = sinkLabels.get(s.id);
    if (box === undefined) return { ...rest2, points };
    return { ...rest2, points, labelBox: box, labelAt: [box.x + box.width / 2, box.y + box.height / 2] as [number, number] };
  });

  return {
    width: Math.max(layout.width, frame.x + frame.width),
    height: frame.y + frame.height,
    nodes: newNodes,
    edges: newEdges,
    groups: layout.groups,
    leftOver: frame,
  };
}

/**
 * What a focus lights (fix spec §6.2). An item: every row and arrow of that good, the boxes that make it (`producers`)
 * and those that take it (`consumers`). A box: its rows and arrows and the boxes at their other ends, those it takes
 * from as producers and those it gives to as consumers. An arrow: it, its two rows and its two boxes. Null for no focus,
 * and for a focus on nothing this graph has (so nothing dims for a good the plan no longer has).
 */
export function focusSets(graph: { nodes: FlowNode[]; edges: FlowEdge[] }, focus: Focus): FocusSets | null {
  if (focus === null) return null;
  const sets: FocusSets = { nodes: new Set(), edges: new Set(), ports: new Set(), producers: new Set(), consumers: new Set() };
  const light = (e: FlowEdge): void => {
    sets.edges.add(e.id);
    sets.ports.add(e.fromPort);
    sets.ports.add(e.toPort);
    sets.nodes.add(e.from);
    sets.nodes.add(e.to);
  };
  if (focus.kind === 'item') {
    for (const n of graph.nodes) {
      for (const r of n.rows) {
        if (r.key !== focus.key) continue;
        sets.ports.add(r.port);
        sets.nodes.add(n.id);
        (r.side === 'out' ? sets.producers : sets.consumers).add(n.id);
      }
    }
    for (const e of graph.edges) if (e.key === focus.key) light(e);
  } else if (focus.kind === 'node') {
    const node = graph.nodes.find((n) => n.id === focus.id);
    if (node !== undefined) {
      sets.nodes.add(node.id);
      for (const r of node.rows) sets.ports.add(r.port);
      for (const e of graph.edges) {
        if (e.to === node.id) {
          light(e);
          sets.producers.add(e.from);
        } else if (e.from === node.id) {
          light(e);
          sets.consumers.add(e.to);
        }
      }
    }
  } else {
    const edge = graph.edges.find((e) => e.id === focus.id);
    if (edge !== undefined) {
      light(edge);
      sets.producers.add(edge.from);
      sets.consumers.add(edge.to);
    }
  }
  return sets.nodes.size === 0 ? null : sets;
}

/** Which boxes count as making a good first: steps (and collapsed lines), then imports, then the stubs of what is missing. */
const PRODUCER_RANK: Readonly<Record<FlowNodeKind, number>> = { [FlowNodeKind.Step]: 0, [FlowNodeKind.Line]: 0, [FlowNodeKind.Import]: 1, [FlowNodeKind.Missing]: 2, [FlowNodeKind.Out]: 3, [FlowNodeKind.Sink]: 3 };

/**
 * The box Find and the Show buttons centre for a good (fix spec §6.2): the step that makes most of it, else its import
 * stub, else the stub of an input nothing supplies; a good only taken, its first taker; undefined when the graph has none.
 */
export function firstProducer(graph: { nodes: FlowNode[] }, key: StuffKey): string | undefined {
  let best: { id: string; rank: number; perSecond: number } | undefined;
  for (const n of graph.nodes) {
    for (const r of n.rows) {
      if (r.key !== key || r.side !== 'out') continue;
      const candidate = { id: n.id, rank: PRODUCER_RANK[n.kind], perSecond: r.perSecond ?? 0 };
      if (best === undefined || candidate.rank < best.rank
        || (candidate.rank === best.rank && (candidate.perSecond > best.perSecond || (candidate.perSecond === best.perSecond && candidate.id < best.id)))) {
        best = candidate;
      }
    }
  }
  return best?.id ?? graph.nodes.find((n) => n.rows.some((r) => r.key === key))?.id;
}

/** The box to bring into view for a focus: an item's first producer, the box itself, an arrow's source. */
export function focusAnchor(graph: { nodes: FlowNode[]; edges: FlowEdge[] }, focus: Focus): string | undefined {
  if (focus === null) return undefined;
  if (focus.kind === 'item') return firstProducer(graph, focus.key);
  if (focus.kind === 'node') return graph.nodes.some((n) => n.id === focus.id) ? focus.id : undefined;
  return graph.edges.find((e) => e.id === focus.id)?.from;
}

/** The view that puts the middle of `node` in the middle of the canvas, at the view's zoom. */
export function centreOn(
  node: { x: number; y: number; width: number; height: number }, view: { zoom: number; x: number; y: number }, canvas: { width: number; height: number },
): { zoom: number; x: number; y: number } {
  return { zoom: view.zoom, x: canvas.width / 2 - (node.x + node.width / 2) * view.zoom, y: canvas.height / 2 - (node.y + node.height / 2) * view.zoom };
}

/**
 * A laid-out picture as a new layout's glide reads it (Phase 2 spec §16.3): where its boxes stand (a Flow diagram's open lines' frames too,
 * `groups`), each by its id, and the points of its arrows. A Flow layout and a Connections picture are both one.
 */
export interface PlacedPicture {
  nodes: ReadonlyArray<{ id: string; x: number; y: number }>;
  edges: ReadonlyArray<{ id: string; points: ReadonlyArray<readonly [number, number]> }>;
  groups?: ReadonlyArray<{ id: string; x: number; y: number }>;
}

/**
 * What a new layout changed (Phase 2 spec §16.3): the boxes on both at another place, from where to where (`moved`); those only on the new
 * (`entered`) and only on the old (`left`); and the arrows whose points changed, with the new ones (`rerouted`).
 */
export interface LayoutChange {
  moved: Array<{ id: string; from: [number, number]; to: [number, number] }>;
  entered: string[]; left: string[]; rerouted: string[];
}

/**
 * A new layout that changes more boxes than this (moves them, brings them or drops them) snaps into place instead of gliding, so no frame of a big
 * plan runs long (review focus 4).
 */
export const GLIDE_LIMIT = 200;

/** Whether two arrows run through the same points. */
function samePoints(a: ReadonlyArray<readonly [number, number]>, b: ReadonlyArray<readonly [number, number]>): boolean {
  return a.length === b.length && a.every(([x, y], i) => x === b[i]?.[0] && y === b[i]?.[1]);
}

/**
 * What `after` changed of `before` (Phase 2 spec §16.3): a box is a node or an open line's frame, by its id (a line keeps its id, `line:<key>`,
 * from its collapsed box to its open frame, so it moves); one at the same place is not moved, and an arrow through the same points is not
 * rerouted, so the same layout again (every SSE refetch's) changes nothing, and so does a first one (`before` null). The lists follow `after`'s
 * order, `left` `before`'s.
 */
export function layoutChange(before: PlacedPicture | null, after: PlacedPicture): LayoutChange {
  const change: LayoutChange = { moved: [], entered: [], left: [], rerouted: [] };
  if (before === null) return change;
  const boxes = (p: PlacedPicture): ReadonlyArray<{ id: string; x: number; y: number }> => [...p.nodes, ...(p.groups ?? [])];
  const was = new Map(boxes(before).map((b) => [b.id, b]));
  const now = boxes(after);
  for (const box of now) {
    const old = was.get(box.id);
    if (old === undefined) change.entered.push(box.id);
    else if (old.x !== box.x || old.y !== box.y) change.moved.push({ id: box.id, from: [old.x, old.y], to: [box.x, box.y] });
  }
  const kept = new Set(now.map((b) => b.id));
  for (const box of boxes(before)) if (!kept.has(box.id)) change.left.push(box.id);
  const routes = new Map(before.edges.map((e) => [e.id, e.points]));
  for (const edge of after.edges) {
    const old = routes.get(edge.id);
    if (old === undefined || !samePoints(old, edge.points)) change.rerouted.push(edge.id);
  }
  return change;
}

/**
 * Whether a new layout's change glides: it changes GLIDE_LIMIT boxes or fewer, those it moves, brings and drops (review focus 4; ledger ruling
 * P2-R119: a new target on a big line drops nearly every box and brings as many, moving few or none); a bigger one snaps. The arrows it reroutes
 * only fade, and do not count.
 */
export function glidable(change: LayoutChange): boolean {
  return change.moved.length + change.entered.length + change.left.length <= GLIDE_LIMIT;
}

/** The tag in which a lit arrow writes its good and rate ("1x Copper Wire · 2/h", fix spec §6.2), drawn above the boxes. */
export interface EdgeTag extends Box { text: string }

/**
 * Where a lit arrow writes "name · rate": over ELK's label box when the arrow has one, stretched away from the port the
 * arrow shares (so the tags of arrows into one port stay apart, as their labels do); else on the middle of the arrow's
 * longest segment, above it when that segment runs across.
 */
export function edgeTag(edge: Pick<FlowLayout['edges'][number], 'name' | 'rate' | 'points' | 'labelBox'>): EdgeTag | undefined {
  const text = `${edge.name} · ${edge.rate}`;
  const width = Math.ceil(text.length * LABEL_CHAR_WIDTH) + LABEL_PADDING;
  const height = LABEL_HEIGHT + 2;
  const box = edge.labelBox;
  const start = edge.points[0];
  const end = edge.points.at(-1);
  if (box !== undefined) {
    const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
    // A head label sits by the arrow's end: the tag grows back along the arrow from there.
    const head = start === undefined || end === undefined || Math.hypot(end[0] - cx, end[1] - cy) <= Math.hypot(start[0] - cx, start[1] - cy);
    return { text, width, height, x: head ? box.x + box.width - width : box.x, y: cy - height / 2 };
  }
  let best: { x: number; y: number; across: boolean } | undefined;
  let longest = -1;
  for (let i = 1; i < edge.points.length; i += 1) {
    const [ax, ay] = edge.points[i - 1] as [number, number];
    const [bx, by] = edge.points[i] as [number, number];
    const length = Math.hypot(bx - ax, by - ay);
    if (length <= longest) continue;
    longest = length;
    best = { x: (ax + bx) / 2, y: (ay + by) / 2, across: ay === by };
  }
  if (best === undefined) return undefined;
  return { text, width, height, x: best.x - width / 2, y: best.across ? best.y - height - 2 : best.y - height / 2 };
}

/** Every good the diagram shows, by name, for Find item. */
export function findableGoods(graph: { nodes: FlowNode[] }, plan: Plan): Array<{ key: StuffKey; name: string }> {
  const keys = new Set(graph.nodes.flatMap((n) => n.rows.map((r) => r.key)));
  return [...keys].map((key) => ({ key, name: plan.names?.[key] ?? key }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || byString(a.key, b.key));
}

/** The integrity issues, most serious first (fix spec R11): the order of the plan banner and of the issues box. */
export const ISSUE_ORDER: readonly PlanIssueCode[] = ['orphan-input', 'short-input', 'multi-producer', 'bought-and-made'];

/** A warning's or an issue's identity: the same problem of the same good at the same step. */
export function problemId(p: { code: string; key?: StuffKey | undefined; stepId?: string | undefined }): string {
  return `${p.code}|${p.key ?? ''}|${p.stepId ?? ''}`;
}

/**
 * One line of the issues box above the diagram: the issue, its words, and for a good made two ways the bigger maker,
 * whose recipe "Keep only" pins (`machine`: how the button names it), and a note in plain words (`stays`) on what that
 * pin may leave in the plan or, once it is in place, does leave ("Updating…" until the plan of the pin is on screen).
 */
export interface FlowIssueLine { issue: PlanIssue; text: string; keepOnly?: { recipeId: string; machine: string }; stays?: string }

/**
 * Why a "Keep only" pin of `key` may not take `step`, another maker of it, out of the plan, in words after "which …"
 * (plan 09's final review): the planner's walk may keep the step for something else. The client sees only the plan, so
 * these are two signs a plan shows, null otherwise, and a guess either way: a step named here may still go, and one not
 * named may stay (a distillation run for another fraction). How often each happens on the 2.9 export: fix spec §6.2
 * "Issues".
 */
function keptBy(plan: Plan, index: PlanIndex, step: PlanStep, key: StuffKey): string | null {
  const name = (k: StuffKey): string => plan.names?.[k] ?? k;
  // It makes another good the line takes from it that another step makes as its main output, so the walk keeps it for
  // that good too (GEC HV's salt water electrolysis, run for Chlorine beside the canner, made 2 % of its Hydrogen Cells).
  const forGoods = [...(index.outputs.get(step.id) ?? [])].filter(([good, side]) => good !== key && !FREE_KEYS.includes(good)
    && side.peers.some((p) => p.node !== SINK && p.perSecond > 0)
    && (index.producers.get(good) ?? []).some((p) => p.main && p.stepId !== step.id)).map(([good]) => name(good));
  if (forGoods.length > 0) return `the line runs for ${joinNames(forGoods)}`;
  // It empties containers another step fills (one item in, as many of another out beside the fluid `key`): the walk adds
  // it with whatever makes the filled ones (fix spec D14).
  const [filled, ...more] = step.inputs;
  const handedBack = step.outputs.filter((o) => o.key !== key);
  const empty = handedBack.length === 1 ? handedBack[0] : undefined;
  if (!isFluidKey(key) || filled === undefined || more.length > 0 || isFluidKey(filled.key) || empty === undefined
    || isFluidKey(empty.key) || empty.amount !== filled.amount) return null;
  const made = (index.inputs.get(step.id)?.get(filled.key)?.peers ?? []).some((p) => p.node !== RAW && p.perSecond > 0);
  return made ? `empties the ${name(filled.key)} the line makes` : null;
}

/**
 * The makers of one good by name: each step's machine, and where two of them share a machine, the input that sets each
 * apart, else the output ("Advanced Electrolyzer II on Salt Water", "… making Sodium Hydroxide Dust"; `the` reads
 * "the Advanced Electrolyzer II on Salt Water" inside a sentence).
 */
function makerNames(plan: Plan, makers: readonly PlanStep[]): Map<string, { name: string; the: string }> {
  const named = new Map<string, { name: string; the: string }>();
  for (const step of makers) {
    const twins = makers.filter((s) => s !== step && s.machine.name === step.machine.name);
    const apart = (side: (s: PlanStep) => readonly { key: StuffKey }[]): StuffKey | undefined =>
      side(step).find((p) => twins.every((t) => !side(t).some((q) => q.key === p.key)))?.key;
    const input = twins.length === 0 ? undefined : apart((s) => s.inputs);
    const output = twins.length === 0 || input !== undefined ? undefined : apart((s) => s.outputs);
    const by = input !== undefined ? ` on ${plan.names?.[input] ?? input}` : output !== undefined ? ` making ${plan.names?.[output] ?? output}` : '';
    named.set(step.id, { name: `${step.machine.name}${by}`, the: by === '' ? step.machine.name : `the ${step.machine.name}${by}` });
  }
  return named;
}

/**
 * What does not add up (fix spec §6.2 "Issues"), most serious first: each issue in the server's words when the plan
 * carries them, else `issueText`'s; a good made two ways also names the step that makes most of it, whose recipe
 * "Keep only" pins, and a note on the other makers the walk may keep for something else (`keptBy`: "may not change
 * this", "may still leave"). Once `settings` pin a recipe for the good (Keep only, or the step panel's "Use only this
 * recipe"), the line offers no Keep only until the plan of those settings is on screen (its `settingsHash`; the plan of
 * the settings before stays up for the 1 to 5 s of the replan, review of the plan 09 follow-ups) and says "Updating…".
 * Then, with the pinned recipe one of the makers and the issue still there, the pin is in place: no Keep only, which
 * would change nothing or only move the pin, and the line says which makers stay.
 */
export function flowIssueLines(plan: Plan, index: PlanIndex = indexPlan(plan), settings?: PlanSettings): FlowIssueLine[] {
  const served = new Map(plan.warnings.map((w) => [problemId(w), w.text]));
  const steps = new Map(plan.steps.map((s) => [s.id, s]));
  /** Whether the plan on screen is the plan of `settings`, worked out once, when a pinned good asks. */
  let current: boolean | undefined;
  const isCurrent = (s: PlanSettings): boolean => (current ??= plan.settingsHash === settingsHash(s));
  return [...index.issues].sort((a, b) => ISSUE_ORDER.indexOf(a.code) - ISSUE_ORDER.indexOf(b.code)).map((issue) => {
    const line: FlowIssueLine = { issue, text: served.get(problemId(issue)) ?? issueText(issue, plan) };
    if (issue.code !== 'multi-producer') return line;
    const makers = (issue.stepIds ?? (issue.stepId === undefined ? [] : [issue.stepId])).flatMap((id, i) => {
      const step = steps.get(id);
      return step === undefined ? [] : [{ step, share: formatPercent(issue.share?.[i] ?? 0) }];
    });
    const [bigger, ...others] = makers;
    if (bigger === undefined) return line;
    const names = makerNames(plan, makers.map((m) => m.step));
    const nameOf = (step: PlanStep): { name: string; the: string } => names.get(step.id) ?? { name: step.machine.name, the: step.machine.name };
    const pin = settings?.recipeChoice?.[issue.key];
    if (pin !== undefined && settings !== undefined && !isCurrent(settings)) {
      line.stays = 'Updating…';
      return line;
    }
    const held = pin === undefined ? undefined : makers.find((m) => m.step.recipeId === pin);
    if (held !== undefined) {
      const stay = makers.filter((m) => m !== held).map((m) => {
        const why = keptBy(plan, index, m.step, issue.key);
        return `the ${m.share} still comes from ${nameOf(m.step).the}${why === null ? '' : `, which ${why}`}`;
      });
      line.stays = `${nameOf(held.step).name} is pinned for ${plan.names?.[issue.key] ?? issue.key}${stay.length === 0 ? '' : `: ${stay.join('; ')}`}.`;
      return line;
    }
    line.keepOnly = { recipeId: bigger.step.recipeId, machine: nameOf(bigger.step).name };
    const kept = others.flatMap((m) => {
      const why = keptBy(plan, index, m.step, issue.key);
      return why === null ? [] : [{ ...m, why }];
    });
    if (kept.length === 0) return line;
    line.stays = kept.length === others.length
      ? `Keep only may not change this: ${kept.map((k) => `the ${k.share} comes from ${nameOf(k.step).the}, which ${k.why}`).join('; ')}.`
      : `Keep only may still leave ${joinNames(kept.map((k) => `the ${k.share} from ${nameOf(k.step).the}, which ${k.why}`))}.`;
    return line;
  });
}

/** `declineReuse` with `mteId` taken out (`reuse`) or put in, sorted ascending without repeats. */
export function reusePatch(settings: PlanSettings, mteId: number, reuse: boolean): Partial<PlanSettings> {
  const declined = new Set(settings.declineReuse ?? []);
  if (reuse) declined.delete(mteId);
  else declined.add(mteId);
  return { declineReuse: [...declined].sort((a, b) => a - b) };
}

/** "Use only this recipe for <good>": `recipeChoice` pinning `recipeId` for `key`. */
export function useOnlyPatch(settings: PlanSettings, key: StuffKey, recipeId: string): Partial<PlanSettings> {
  return { recipeChoice: { ...settings.recipeChoice, [key]: recipeId } };
}

/** "Import <good> instead", "We already make <line>": `stopItems` with `key` in it. */
export function importInsteadPatch(settings: PlanSettings, key: StuffKey): Partial<PlanSettings> {
  return { stopItems: toggleList(settings.stopItems, key, true) };
}

/** "Make it here instead": `expandItems` with `key` in it. */
export function makeHerePatch(settings: PlanSettings, key: StuffKey): Partial<PlanSettings> {
  return { expandItems: toggleList(settings.expandItems, key, true) };
}

/** "We already have a supply of <good>" (`on`) or "Plan its generator again": `haveSupply` with `key` put in or out. */
export function haveSupplyPatch(settings: PlanSettings, key: StuffKey, on: boolean): Partial<PlanSettings> {
  return { haveSupply: toggleList(settings.haveSupply ?? [], key, on) };
}

/** The `optionChoice` key of one ingredient slot of a recipe (fix spec R9). */
export function optionSlotKey(recipeId: string, slot: number): string {
  return `${recipeId}#${slot}`;
}

/** "Pin this option" (`key`) or "Let the planner choose" (null): `optionChoice` with that slot's pin set or taken out. */
export function optionPatch(settings: PlanSettings, recipeId: string, slot: number, key: StuffKey | null): Partial<PlanSettings> {
  const pins = { ...(settings.optionChoice ?? {}) };
  const slotKey = optionSlotKey(recipeId, slot);
  if (key === null) delete pins[slotKey];
  else pins[slotKey] = key;
  return { optionChoice: pins };
}

function seconds(ticks: number): string {
  return trimZeros((ticks / TICKS_PER_SECOND).toFixed(2));
}

/** What the overclocks did: heat overclocks (EBF coils) first, else perfect overclocks, else the normal ×4 / ÷2. */
function overclockKind(oc: NonNullable<PlanStep['oc']>): string {
  if (oc.heatOverclocks > 0) return `(${oc.heatOverclocks} perfect from heat)`;
  return oc.perfect ? '(×4 EU/t, ÷4 time)' : '(×4 EU/t, ÷2 time)';
}

/**
 * The overclock math of a step in four lines: the recipe, the machine, the overclocks and their result, and how many
 * machines the rate needs. A step without its overclock inputs reads as the machine's tier voltage and 1 A. A rare run
 * reads as how often it comes, and a machine that runs at all is never "0% busy" (fix spec §6.1).
 */
export function ocLines(step: PlanStep): string[] {
  const oc = step.oc ?? {
    recipeEuPerTick: step.euPerTick, recipeDurationTicks: step.durationTicks, machineVoltage: V[step.machine.tier] ?? 0,
    machineAmps: 1, perfect: false, heatOverclocks: 0,
  };
  const n = step.overclocks;
  const how = n > 0 ? ` ${overclockKind(oc)}` : '';
  const busy = step.count * step.utilization;
  // The rate one machine manages, parallels included; machines that never run fall back to one run per duration.
  const perMachine = busy > 0 ? step.runsPerSecond / busy : step.durationTicks > 0 ? TICKS_PER_SECOND / step.durationTicks : 0;
  return [
    `Recipe: ${oc.recipeEuPerTick} EU/t × ${oc.recipeDurationTicks} t (${seconds(oc.recipeDurationTicks)} s)`,
    `Machine: ${tierText(step.machine.tier)}, ${oc.machineVoltage} V × ${oc.machineAmps} A`,
    `${n} ${n === 1 ? 'overclock' : 'overclocks'}${how} → ${step.euPerTick} EU/t × ${step.durationTicks} t`,
    `One machine: ${runsText(perMachine)} · needed: ${runsText(step.runsPerSecond)} → ${machinesText(step.count)}, ${formatPercent(step.utilization)} busy`,
  ];
}

/** Under 1 by more than this, an item's nominal amount a run is less than one item (a crop harvest's expected drop), not rounding. */
const BELOW_ONE = 1e-9;
/** A stack count's units, each 1,000 of the one before: an item's, and a fluid's (litres, buckets, thousands of buckets). */
const ITEM_UNITS = ['', 'k', 'M'] as const;
const FLUID_UNITS = ['L', 'B', 'kB', 'MB'] as const;

/** One slot of the recipe card (Phase 2 spec §8.3): a good, what one run takes or makes of it when it comes, and how often it comes (1: every run). */
export interface RecipeSlot { key: StuffKey; amount: number; chance: number }

/**
 * The slots of a run's inputs or outputs (Phase 2 spec §8.5): each product at its nominal amount, its expected amount over its chance; one a
 * run never takes or makes left out. An item a run makes less than one of (a crop farm's harvest, add-on 17: 0.9 Sticky Resin) is one at
 * that chance, as NEI draws a drop that does not always come (plan ruling farm-step-card); a fluid keeps its litres, and GT's nominal amounts
 * are whole, so no GT slot changes.
 */
export function recipeSlots(products: readonly Product[]): RecipeSlot[] {
  return products.filter((p) => p.amount > 0 && p.chance > 0).map((p) => {
    const amount = p.chance < 1 ? p.amount / p.chance : p.amount;
    return !isFluidKey(p.key) && amount < 1 - BELOW_ONE ? { key: p.key, amount: 1, chance: p.amount } : { key: p.key, amount, chance: p.chance };
  });
}

/**
 * The stack count a slot draws (Phase 2 spec §8.2), as Minecraft writes one: an item none for one, then its number to 999, then thousands
 * (`1.5k`, `12k`); a fluid its litres to 999 (`144L`), then buckets (`1B`, `2.3B`, `12B`) and thousands of them (`1kB`). Past its first unit
 * a figure keeps one decimal below 10 (`.0` dropped) and is whole above, and one that rounds to 1,000 of its unit is written in the next.
 */
export function stackText(key: StuffKey, amount: number): string {
  if (!Number.isFinite(amount)) return '';
  const fluid = isFluidKey(key);
  const units = fluid ? FLUID_UNITS : ITEM_UNITS;
  let value = fluid ? Math.max(1, Math.round(amount)) : Math.round(amount);
  if (!fluid && value <= 1) return '';
  let unit = 0;
  while (unit < units.length - 1 && Math.round(value) >= 1000) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) return `${value}${units[0]}`;
  const tenths = Math.round(value * 10) / 10;
  return `${tenths < 10 ? tenths : Math.round(value)}${units[unit]}`;
}

/**
 * A slot's chance tag (Phase 2 spec §8.1), short enough to stay inside its 36 px slot: a whole percent, "<1%" below one, and never "100%" for
 * a chance below a hundred ("99%"); the slot's name and tip say the whole chance (`formatPercent`). Measured in the app, Pixelify's % is 12.1
 * px and VT323's digits 6.45 px, so "<0.1%" (39.9 px), "99.5%" (37.9) and ">99%" (33.4) pass the 32 px a tag has (2 px in, then its 2 px
 * shadow), where "<1%" is 27.0 px and "99%" 25.0.
 */
export function chanceTag(chance: number): string {
  return chance < 0.01 ? '<1%' : `${Math.min(99, Math.round(chance * 100))}%`;
}

/** A readout of the recipe card (Phase 2 spec §8.1): its label and its value. */
export interface RecipeStat { label: string; value: string }

/**
 * The recipe card's readouts (Phase 2 spec §8.1): its machines (`×5`; "Shared machines" for a sharing pool's), how busy they are, the power
 * one draws and what they all draw, the owned machines of other tiers that run the step beside them included (`reused.others`, plan 12); a
 * hand step, which has no machine, how busy only.
 */
export function recipeStats(step: PlanStep): RecipeStat[] {
  const busy: RecipeStat = { label: 'Busy', value: formatPercent(step.utilization) };
  if (step.handCraft) return [busy];
  const others = (step.reused?.others ?? []).reduce((sum, o) => sum + o.count * o.euPerTick, 0);
  return [
    { label: step.pool === undefined ? 'Machines' : 'Shared machines', value: `×${step.count}` },
    busy,
    { label: 'EU/t each', value: formatNumber(step.euPerTick) },
    { label: 'EU/t total', value: formatNumber(step.count * step.euPerTick + others) },
  ];
}

/** An overclock chip of the recipe card (Phase 2 spec §8.1): what overclocking did (`now`, green) or a note on it (`note`, amber). */
export interface OcChip { text: string; tone: 'now' | 'note' }

/**
 * What overclocking did, as chips (Phase 2 spec §8.1): "No overclock at LV", or "1 overclock at MV" and how much faster a run is for it ("2×
 * faster": the recipe's ticks over the step's), then whether its overclocks were perfect, from an EBF's coil heat ("2 perfect from heat")
 * or the machine's own ("perfect overclocks"). None by hand or on a crafting table or a furnace, which have no voltage tier to name (as
 * they have no tier chip: plan ruling pseudo-tier-chip).
 */
export function ocChips(step: PlanStep): OcChip[] {
  if (step.handCraft || isPseudoMachineId(machineKeyOf(step.machine))) return [];
  const tier = tierText(step.machine.tier);
  const n = step.overclocks;
  if (!(n > 0)) return [{ text: `No overclock at ${tier}`, tone: 'now' }];
  const chips: OcChip[] = [{ text: `${n} ${n === 1 ? 'overclock' : 'overclocks'} at ${tier}`, tone: 'now' }];
  const oc = step.oc;
  if (oc === undefined) return chips;
  const faster = oc.recipeDurationTicks / step.durationTicks;
  if (Number.isFinite(faster) && faster > 1) chips.push({ text: `${formatNumber(faster)}× faster`, tone: 'note' });
  if (oc.heatOverclocks > 0) chips.push({ text: `${oc.heatOverclocks} perfect from heat`, tone: 'note' });
  else if (oc.perfect) chips.push({ text: 'perfect overclocks', tone: 'note' });
  return chips;
}

/**
 * How full the recipe card's energy bar is (Phase 2 spec §8.5): the step's EU/t over what one of its machines can draw, its voltage times its
 * amps (without the overclock inputs, its tier's voltage at 1 A, as `ocLines` reads it), between 0 and 1; null by hand or at 0 EU/t.
 */
export function powerShare(step: PlanStep): number | null {
  if (step.handCraft || !(step.euPerTick > 0)) return null;
  const most = step.oc === undefined ? (V[step.machine.tier] ?? 0) : step.oc.machineVoltage * step.oc.machineAmps;
  return most > 0 ? Math.min(1, step.euPerTick / most) : null;
}
