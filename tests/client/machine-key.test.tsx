// Two machines of another mod are two machines (multi-mod phase 2, M3b). A plan payload tells them apart by `machineId` alone: every
// machine outside GregTech and the three pseudo machines carries the same placeholder `mteId` (`NO_MTE_ID`, shared/ids.ts), so a client
// that keys, counts, chooses or draws a machine by that number shows one row where the plan has two, one choice where it has two, and one
// machine's icon in the other's slot. Every one of those reads goes through `machineKeyOf` (state/machine-key.ts) — the build list, a
// step's machine tier chooser and its reuse lines, the flow's machine readouts and their icons, the key-numbers strip and the map's line
// summary. A plan saved before `machineId`, whose machines are all GT tile ids and pseudo machines, renders exactly as it did: the key of
// `{ mteId: 111 }` is `gt:111` (`machineIdOfLegacy`), and a GT machine is drawn and named as before.

import { afterEach, describe, it, expect, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MaterialsView } from '../../src/client/views/MaterialsView.tsx';
import { MachineTierSection, StepPanel } from '../../src/client/views/StepPanel.tsx';
import { machineIconKey, machineReadout } from '../../src/client/views/flow-model.ts';
import { machineCount } from '../../src/client/views/key-numbers.ts';
import { setMaterialsView } from '../../src/client/state/materials-view.ts';
import { machineKeyOf, UNKNOWN_MACHINE_NS, unknownMachineKey } from '../../src/client/state/machine-key.ts';
import { lineSummary } from '../../src/client/map/LinePanel.tsx';
import { NO_MTE_ID, type MachineId } from '../../src/shared/ids.ts';
import { defaultSettings } from '../../src/shared/project/apply-op.ts';
import type { Plan, PlanSettings, PlanStep, StepTier } from '../../src/shared/types/plan.ts';
import { sampleLayout } from './layout-fixture.ts';
import { keepIn } from './storage-stub.ts';

/** What a reader sees: the markup without its tags and comments, entities decoded, runs of white space as one space. */
function text(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

/** Every element in `node` (a tree of unrendered elements) that `match` accepts, depth first. */
function findAll(node: ReactNode, match: (e: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap((n: ReactNode) => findAll(n, match));
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [...(match(node) ? [node] : []), ...findAll(node.props.children as ReactNode, match)];
}

/**
 * The keys a page gives the elements it lists. Two rows that share one key are one row to React: the second takes the first's
 * place, so a list of two machines keyed by the `mteId` they share draws one row and one machine's icon stands for both.
 */
function keysOf(node: ReactNode, match: (e: ReactElement<Record<string, unknown>>) => boolean): Array<string | null> {
  return findAll(node, match).map((e) => e.key);
}

const render = (node: ReactElement): string => renderToStaticMarkup(node);

// Two machines of another mod: one `mteId`, two machine ids, one tier; and a GT machine of a plan saved before `machineId`.
const MACERATOR = { mteId: NO_MTE_ID, machineId: 'ic2:macerator', name: 'Macerator', tier: 1 };
const COMPRESSOR = { mteId: NO_MTE_ID, machineId: 'ic2:compressor', name: 'Compressor', tier: 1 };
const WIREMILL = { mteId: 111, name: 'Basic Wiremill', tier: 1 };

const S = (p: Partial<PlanSettings> = {}): PlanSettings => ({ ...defaultSettings(), ...p });
const step = (p: Partial<PlanStep> & Pick<PlanStep, 'id'>): PlanStep => ({
  recipeId: p.id, mapId: 'gt.recipe.macerate', machine: MACERATOR, count: 1, owned: 0,
  runsPerSecond: 0.5, utilization: 0.5, euPerTick: 16, durationTicks: 100, overclocks: 0, inputs: [], outputs: [], alternatives: [],
  handCraft: false, warnings: [], ...p,
});
const planOf = (p: Partial<Plan>): Plan => ({
  settingsHash: 'h', exportId: 'e', tier: 1, reachable: [], unlocks: [], steps: [], flows: [], rawInputs: [], byproducts: [],
  buildTotals: [], buildSteps: [], warnings: [], status: 'ok', power: { peakEUt: 0, averageEUt: 0, voltageTier: 1, amps: 0 }, ...p,
});
const panel = (s: PlanStep, plan: Plan, settings = S()): string =>
  text(render(<StepPanel step={s} plan={plan} settings={settings} send={() => {}} onClose={() => {}} per="min" />));
const panelHtml = (s: PlanStep, plan: Plan, settings = S()): string =>
  render(<StepPanel step={s} plan={plan} settings={settings} send={() => {}} onClose={() => {}} per="min" />);

// The build list's rows, in the order the page groups them, and the "Machine tier" radios, `*` after the checked one.
const buildRows = (html: string): string[] => [...html.matchAll(/data-row="(build:[^"]*)"/g)].map((m) => m[1]!);
const radios = (html: string): string[] => {
  const set = /<fieldset[^>]*data-machine-tier=""[^>]*>.*?<\/fieldset>/s.exec(html)?.[0] ?? '';
  return [...set.matchAll(/<label[^>]*>(<input[^>]*>)(.*?)<\/label>/gs)].map((m) => `${text(m[2] ?? '').trim()}${/checked=""/.test(m[1] ?? '') ? ' *' : ''}`);
};
/** The lines of the panel's "Reuse" section, as a reader sees them. */
const reuseLines = (html: string): string[] => {
  const set = /<section class="flow-panel-section">(?:(?!<\/section>).)*>Reuse(?:(?!<\/section>).)*<\/section>/s.exec(html)?.[0] ?? '';
  return [...set.matchAll(/<p>(.*?)<\/p>/gs)].map((m) => text(m[1] ?? ''));
};

// The build list of a line that builds both mod machines, and one GT machine of a plan saved before `machineId`.
const names = {
  'ic2:macerator@0': 'Macerator', 'ic2:compressor@0': 'Compressor', 'machine:111@0': 'Basic Wiremill', 't:iron_ingot@0': 'Iron Ingot',
};
const bom = planOf({
  names,
  buildList: [
    { key: 'ic2:macerator@0', amount: 2, why: '2× Macerator',
      made: { recipeId: 'ic2.macerator', mapId: 'ic2.macerate', machine: { ...MACERATOR, source: 'new' }, runs: 2 } },
    { key: 'ic2:compressor@0', amount: 1, why: '1× Compressor',
      made: { recipeId: 'ic2.compressor', mapId: 'ic2.compress', machine: { ...COMPRESSOR, source: 'new' }, runs: 1 } },
    { key: 'machine:111@0', amount: 1, why: '1× Basic Wiremill',
      made: { recipeId: 'gt.recipe.wiremill', mapId: 'gt.recipe.wiremill', machine: { ...WIREMILL, source: 'new' }, runs: 1 } },
  ],
});
const materialsView = (p: Plan): string => render(<MaterialsView
  project={{ id: 'p', name: 'x', createdAt: '', createdBy: '', rev: 3, settings: { mode: 'rate', per: 'hour', stopItems: [], expandItems: [] },
    world: { scanId: null, baseId: null }, placement: null, notes: [], marks: {} } as never} plan={p} send={() => {}} me="Ann" />);

// A step two machines of another mod run at one tier, and the owned machines of both that run it beside them.
type PayloadMachine = { mteId: number; machineId?: MachineId; name: string; tier: number };
const tierOf = (m: PayloadMachine, p: Partial<StepTier> = {}): StepTier => ({ ...m, machines: 2, owned: 0, build: 40, ...p });
const mac = step({ id: 'grind', mainOutput: 't:iron_dust@0', tiers: [tierOf(MACERATOR), tierOf(COMPRESSOR, { build: 60 })] });
const grindPlan = planOf({ steps: [mac], names: { ...names, 't:iron_dust@0': 'Iron Dust' } });
const ownedLine = (m: PayloadMachine, count: number) => ({ ...m, count, units: [0], where: [], euPerTick: 16, runsPerSecondPerMachine: 0.5 });
const reusedMac = step({ ...mac, owned: 2, reused: { count: 2, where: [], units: [0], others: [ownedLine(MACERATOR, 1), ownedLine(COMPRESSOR, 1)] } });

afterEach(() => {
  vi.stubGlobal('localStorage', keepIn(new Map()));
  setMaterialsView('list');
  vi.unstubAllGlobals();
});

describe('the key a machine is known by', () => {
  it('is the machineId, and for a plan saved before it the legacy mteId', () => {
    expect(machineKeyOf(MACERATOR)).toBe('ic2:macerator');
    expect(machineKeyOf(COMPRESSOR)).toBe('ic2:compressor');
    expect(machineKeyOf(WIREMILL)).toBe('gt:111');                                     // what the GT icon and the old lists used
    expect(machineKeyOf({ mteId: -1 })).toBe('mc:crafting_table');
    expect(machineKeyOf({ mteId: -2, machineId: 'mc:furnace' })).toBe('mc:furnace');    // the id it names wins over the number
    expect(UNKNOWN_MACHINE_NS).toBe('unknown');
    expect(machineKeyOf({ mteId: NO_MTE_ID })).toBe(unknownMachineKey(NO_MTE_ID));      // a payload the planner never sends
    expect(machineKeyOf({ mteId: NO_MTE_ID })).not.toBe(machineKeyOf({ mteId: NO_MTE_ID, machineId: 'ic2:macerator' }));
    expect(machineKeyOf({ mteId: 1.5 })).toBe('unknown:1.5');
    expect(machineKeyOf({ mteId: 111, machineId: 'no colon here' })).toBe('gt:111');    // a machineId that is no id keys as the mteId
  });
  it('tells the two choices of two machines of one mod apart, which is what the keys here are for', () => {
    // the mteId, the name's mod and the tier are the same for both, so a page that keys by any of them lists one machine twice and React
    // drops the second: the key of each choice is that machine's own id
    const section = MachineTierSection({ step: mac, settings: S(), patch: () => {} });
    expect(section, 'a step of two tiers shows its machine chooser').not.toBeNull();
    expect(keysOf(section!, (e) => e.type === 'label')).toEqual([null, 'ic2:macerator:1', 'ic2:compressor:1']);
  });
});

describe('the build list of two machines of another mod', () => {
  it('shows one row each, and the machine chooser two choices', () => {
    const html = materialsView(bom);
    expect(buildRows(html)).toEqual(['build:ic2:macerator@0', 'build:ic2:compressor@0', 'build:machine:111@0']);
    expect(text(html)).toContain('2× Macerator');
    expect(text(html)).toContain('1× Compressor');
    expect(text(html)).toContain('1× Basic Wiremill');
    // each row's icon is that machine's own item, which the asset lookup answers with a texture and `ItemIcon` with a plain colour
    expect(html).toContain('data-item-key="ic2:macerator@0"');
    expect(html).toContain('data-item-key="ic2:compressor@0"');
  });
  it('keeps the rows of a plan that has no machineId as they were', () => {
    const legacy = planOf({ names, buildList: bom.buildList.slice(2) });
    expect(buildRows(materialsView(legacy))).toEqual(['build:machine:111@0']);
    expect(text(materialsView(legacy))).toContain('1× Basic Wiremill');
  });
});

describe('a step of two machines of another mod', () => {
  it('offers each machine as its own choice at the tier they share', () => {
    expect(radios(panelHtml(mac, grindPlan))).toEqual([
      'Auto *',
      'LV: 2× Macerator — 40 raw to build',
      'LV: 2× Compressor — 60 raw to build',
    ]);
  });
  it('reuses the owned machines of each by its own line', () => {
    expect(reuseLines(panelHtml(reusedMac, grindPlan))).toEqual([
      '2× Macerator (LV) reused — from your list',
      '1× Macerator (LV) reused — from your list',
      '1× Compressor (LV) reused — from your list',
    ]);
  });
  it('keeps one machine choice and one reuse line for a plan that has no machineId', () => {
    const bend = step({ id: 'wire', mapId: 'gt.recipe.wiremill', machine: WIREMILL, mainOutput: 't:iron_dust@0',
      tiers: [tierOf(WIREMILL), tierOf({ mteId: 112, name: 'Advanced Wiremill', tier: 2 }, { machines: 1, build: 90 })] });
    const plan = planOf({ steps: [bend], names: grindPlan.names });
    expect(radios(panelHtml(bend, plan))).toEqual([
      'Auto *', 'LV: 2× Basic Wiremill — 40 raw to build', 'MV: 1× Advanced Wiremill — 90 raw to build']);
    const owned = step({ ...bend, owned: 1, reused: { count: 1, where: [], units: [0], others: [{ mteId: 112, name: 'Advanced Wiremill', tier: 2, count: 1, units: [0], where: [], euPerTick: 8, runsPerSecondPerMachine: 0.5 }] } });
    expect(reuseLines(panelHtml(owned, plan))).toEqual(['1× Basic Wiremill (LV) reused — from your list', '1× Advanced Wiremill (MV) reused — from your list']);
  });
});

describe('the machine a step box draws', () => {
  it('draws a machine of another mod as its own item, and keeps a GT machine as it was', () => {
    expect(machineIconKey(MACERATOR, false)).toBe('ic2:macerator@0');
    expect(machineIconKey(COMPRESSOR, false)).toBe('ic2:compressor@0');
    expect(machineIconKey(WIREMILL, false)).toBe('gregtech:gt.blockmachines@111');
    expect(machineIconKey({ mteId: 121, machineId: 'gt:121', name: 'Basic Assembler', tier: 1 }, false)).toBe('gregtech:gt.blockmachines@121');
    expect(machineIconKey({ mteId: -1, machineId: 'mc:crafting_table', name: 'Crafting Table', tier: 0 }, false)).toBe('minecraft:crafting_table@0');
    expect(machineIconKey({ mteId: -2, name: 'Furnace', tier: 0 }, false)).toBe('minecraft:furnace@0');
    expect(machineIconKey({ mteId: -3, name: 'By hand', tier: 0 }, false)).toBeNull();
    expect(machineIconKey(MACERATOR, true)).toBeNull();
    expect(machineIconKey({ mteId: NO_MTE_ID, name: 'Nothing', tier: 1 }, false)).toBeNull();   // names nothing: no icon, not a placeholder of another machine
  });
  it('chips the tier of a machine of another mod, as it chips a GT machine\'s', () => {
    expect(machineReadout(step({ machine: MACERATOR }))).toMatchObject({ iconKey: 'ic2:macerator@0', tier: { name: 'LV', slug: 'lv' }, power: '16 EU/t' });
    expect(machineReadout(step({ machine: COMPRESSOR }))).toMatchObject({ iconKey: 'ic2:compressor@0', tier: { name: 'LV', slug: 'lv' } });
    expect(machineReadout(step({ machine: WIREMILL }))).toMatchObject({ iconKey: 'gregtech:gt.blockmachines@111', tier: { name: 'LV', slug: 'lv' } });
    expect(machineReadout(step({ machine: { mteId: -2, name: 'Furnace', tier: 0 }, euPerTick: 0 }))).toMatchObject({ iconKey: 'minecraft:furnace@0', tier: null });
  });
});

describe('the machines a plan counts', () => {
  it('counts two machines of another mod as the two types they are', () => {
    const steps = [step({ id: 'grind', machine: MACERATOR, count: 2 }), step({ id: 'press', machine: COMPRESSOR, count: 1, owned: 1 })];
    expect(machineCount({ steps })).toEqual({ total: 3, new: 2 });
    expect(machineCount({ steps, makeN: { totalSeconds: 60, leftovers: [] } })).toEqual({ total: 3, new: 2 });
    // and in a batch, two steps of one of them still share that machine type's machines
    expect(machineCount({ steps: [steps[0]!, step({ id: 'grind2', machine: MACERATOR, count: 2 }), steps[1]!], makeN: { totalSeconds: 60, leftovers: [] } }))
      .toEqual({ total: 3, new: 2 });
  });
  it('counts the machine types of a plan that has no machineId as it did', () => {
    const steps = [step({ id: 'a', machine: WIREMILL }), step({ id: 'b', machine: WIREMILL }),
      step({ id: 'c', machine: { mteId: -1, name: 'Crafting table', tier: 0 } }), step({ id: 'h', handCraft: true })];
    expect(machineCount({ steps })).toEqual({ total: 2, new: 2 });
    expect(machineCount({ steps, makeN: { totalSeconds: 60, leftovers: [] } })).toEqual({ total: 1, new: 1 });
  });
});

describe('the machines the map says the line reuses', () => {
  it('counts the units of two machines of another mod as two machines', () => {
    const steps = [step({ id: 'grind', machine: MACERATOR, owned: 1, reused: { count: 1, where: [], units: [0] } }),
      step({ id: 'press', machine: COMPRESSOR, owned: 1, reused: { count: 1, where: [], units: [0] } })];
    expect(lineSummary(sampleLayout, planOf({ steps })).reused).toBe(2);
    // and the same machine serving two steps is still one
    const both = step({ id: 'grind', machine: MACERATOR, owned: 1, reused: { count: 1, where: [], units: [0] } });
    expect(lineSummary(sampleLayout, planOf({ steps: [both, { ...both, id: 'grind2' }] })).reused).toBe(1);
  });
  it('counts the units of a plan that has no machineId as it did', () => {
    const steps = [step({ id: 'a', machine: WIREMILL, owned: 1, reused: { count: 1, where: [], units: [0] } }),
      step({ id: 'b', machine: { mteId: 112, name: 'Advanced Wiremill', tier: 2 }, owned: 1, reused: { count: 1, where: [], units: [0] } })];
    expect(lineSummary(sampleLayout, planOf({ steps })).reused).toBe(2);
  });
});
