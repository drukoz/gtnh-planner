// A recipe of another mod, planned on its own terms (multi-mod phase 2, M4). A machine outside `gt` and `mc` runs the
// recipe at its own fixed rate (`fixedRate`): its duration and EU/t, never GregTech's doubling overclock — and the tier
// gate stays GregTech's, so a machine of too low a tier runs nothing. A recipe whose duration nobody knows
// (`Recipe.flags.rateUnknown`, `durationTicks` 0) stays plannable: it is run at the rate the plan assumes and says so on
// its step, and nothing in the payload is a NaN. A placeholder machine (an NEI handler that names no machine,
// `Machine.placeholder`) is a pseudo machine's cousin: nothing to build, nothing to place. Nothing here is game data.

import { describe, expect, it } from 'vitest';
import { singleblockOverclock, voltageTier } from '../../../src/shared/gt/overclock.ts';
import { V } from '../../../src/shared/gt/tiers.ts';
import { NO_MTE_ID } from '../../../src/shared/ids.ts';
import { defaultSettings } from '../../../src/shared/project/apply-op.ts';
import { emptyContext, planLine } from '../../../src/server/planner/plan.ts';
import { unitsFromPlan } from '../../../src/server/layout/arrange.ts';
import { ENERGY_UNIT } from '../../../src/shared/types/pack.ts';
import type { Machine, Pack } from '../../../src/shared/types/pack.ts';
import type { Plan, PlanStep } from '../../../src/shared/types/plan.ts';
import { MINI_GT } from '../../helpers/mini-gt.ts';
import { packFromSpec, type PackSpec, type RecipeSpec } from '../../helpers/pack-spec.ts';

const MACERATE = 'ic2.macerate';
const MACERATOR = 'ic2:macerator';
const GRAIN = 't:grain@0';
const IRON = 't:iron_ingot@0';
const RATE_TEXT = 'rate unknown: 1200 runs per minute; set the duration in a mod profile (docs/mod-profiles.md)';

/** Mini-GT plus the mod map `ic2.macerate`, the good its recipes make and `recipes` run on it. */
function modSpec(recipes: readonly RecipeSpec[]): PackSpec {
  const spec = structuredClone(MINI_GT);
  return {
    ...spec,
    items: [...(spec.items ?? []), { key: GRAIN, name: 'Iron Grain' }],
    maps: [...(spec.maps ?? []), { id: MACERATE, name: 'Macerator' }],
    recipes: [...(spec.recipes ?? []), ...recipes],
  };
}

/**
 * The machine the way the loader adds one of another mod (`load.ts` `readMachines`, and an NEI handler's catalyst):
 * `packFromSpec` names machines by mteId, so the test puts it in the pack's own maps, with no `machineByMteId` entry,
 * which only GregTech and the pseudo machines join.
 */
function withMachine(pack: Pack, machine: Machine): Pack {
  pack.machines.set(machine.id, machine);
  pack.machinesByMap.set(MACERATE, [...(pack.machinesByMap.get(MACERATE) ?? []), machine.id]);
  return pack;
}

/** The mod machine `id` of the macerate map, at `tier` (undefined: no tier at all), a placeholder when asked for one. */
function modMachine(id: string, tier?: number, opts: { placeholder?: boolean; name?: string } = {}): Machine {
  const m: Machine = {
    id, mteId: 0, metaName: id, name: opts.name ?? 'Macerator', cls: 'ic2.common.TileMacerator',
    itemKey: `${id}@0`, kind: 'basic', maps: [MACERATE],
  };
  if (tier !== undefined) {
    m.tier = tier;
    m.voltage = V[tier];
  }
  if (opts.placeholder === true) m.placeholder = true;
  return m;
}

/** One macerator recipe: 1 iron ingot into 1 Iron Grain at `eut` EU/t for `dur` ticks. */
function grind(id: string, eut: number, dur: number, flags: RecipeSpec['flags'] = {}): RecipeSpec {
  return { id, map: MACERATE, source: 'mod', in: [[IRON, 1]], out: [[GRAIN, 1]], eut, dur, flags };
}

/** The crafting recipe that builds the mod machine, so the plan may add one. */
function buildMachine(id: string): RecipeSpec {
  return { id: `make-${id}`, map: 'crafting', in: [['t:iron_plate@0', 1]], out: [[`${id}@0`, 1]] };
}

/** A rate plan of 10 Iron Grain an hour at `tier`. */
function settings(tier: number) {
  return { ...defaultSettings(), target: GRAIN, tier, amount: 10, per: 'hour' as const };
}

const stepFor = (plan: Plan, recipeId: string): PlanStep => plan.steps.find((s) => s.recipeId === recipeId) as PlanStep;

/**
 * Every number of a payload, nested. `JSON.stringify` writes a NaN or an Infinity as `null`, so the wire alone proves
 * nothing: the check runs on the object the plan is made of, before it is sent.
 */
function numbers(v: unknown, seen = new WeakSet<object>()): number[] {
  if (typeof v === 'number') return [v];
  if (Array.isArray(v)) return v.flatMap((x) => numbers(x, seen));
  if (typeof v === 'object' && v !== null) {
    if (seen.has(v)) return [];
    seen.add(v);
    return Object.values(v).flatMap((x) => numbers(x, seen));
  }
  return [];
}

describe('a recipe of another mod', () => {
  it('runs the recipe on its own machine at the recipe\'s own rate, at a group tier above it', async () => {
    const pack = withMachine(
      packFromSpec(modSpec([grind('mace-grain', 2, 300), buildMachine(MACERATOR)])),
      modMachine(MACERATOR, 1),
    );
    const plan = await planLine(pack, settings(3), emptyContext());
    expect(plan.status).toBe('ok');

    const step = stepFor(plan, 'mace-grain');
    expect(step.machine).toMatchObject({ machineId: MACERATOR, tier: 1 });
    // no overclock: the recipe's 300 ticks at 2 EU/t, whatever the group's tier
    expect([step.durationTicks, step.euPerTick, step.overclocks]).toEqual([300, 2, 0]);
    expect(step.oc).toMatchObject({ recipeEuPerTick: 2, recipeDurationTicks: 300, machineVoltage: V[1], machineAmps: 1, heatOverclocks: 0 });
    // one tier is offered — the machine's own, with no GregTech hatch tiers above it
    expect((step.tiers ?? []).map((t) => [t.machineId, t.tier])).toEqual([[MACERATOR, 1]]);
  }, 30_000);

  it('never overclocks, where GregTech halves the duration and quadruples the EU/t per overclock', async () => {
    const pack = withMachine(
      packFromSpec(modSpec([grind('mace-grain', 2, 300), buildMachine(MACERATOR)])),
      modMachine(MACERATOR, 3),
    );
    const plan = await planLine(pack, settings(3), emptyContext());
    expect(plan.status).toBe('ok');

    const step = stepFor(plan, 'mace-grain');
    expect([step.durationTicks, step.euPerTick, step.overclocks]).toEqual([300, 2, 0]);
    expect(step.oc).toMatchObject({ machineVoltage: V[3], machineAmps: 1 });
    // what a GregTech singleblock of the same tier makes of the same recipe (gt-mechanics §2.2: two overclocks, each
    // halving the duration and quadrupling the EU/t) — the speed-up the mod machine's step does not take
    const gt = singleblockOverclock({ euPerTick: 2, durationTicks: 300 }, { tier: 3, amps: 1 });
    expect([gt.overclocks, gt.durationTicks, gt.euPerTick]).toEqual([2, 75, 32]);
  }, 30_000);

  it('refuses a machine of too low a tier for the recipe, as GregTech does', async () => {
    const pack = withMachine(
      packFromSpec(modSpec([grind('mace-hot', 128, 100), buildMachine(MACERATOR)])),
      modMachine(MACERATOR, 1),
    );
    expect(voltageTier(128)).toBe(2);   // an MV recipe, on a pack whose only Macerator is LV
    const plan = await planLine(pack, settings(3), emptyContext());
    expect(plan.status).toBe('infeasible');
    expect(plan.steps.some((s) => s.recipeId === 'mace-hot')).toBe(false);
  }, 30_000);

  it('plans a recipe whose duration nobody knows, and says the rate it assumed on its step', async () => {
    const pack = withMachine(
      packFromSpec(modSpec([grind('grind-blind', 2, 0, { rateUnknown: true }), buildMachine(MACERATOR)])),
      modMachine(MACERATOR, 1),
    );
    const plan = await planLine(pack, settings(3), emptyContext());
    expect(plan.status).toBe('ok');

    const step = stepFor(plan, 'grind-blind');
    expect(step.warnings).toContain(RATE_TEXT);
    // the rate the plan ran it at: one tick a run, the fastest a machine can go, so the step caps nothing
    expect([step.durationTicks, step.euPerTick]).toEqual([1, 2]);
    // and the machine count it reports is one machine, the count the build cost counts, not a NaN
    expect(step.count).toBe(1);
    expect(step.owned).toBe(0);
    expect(Number.isFinite(step.utilization)).toBe(true);
    const tiers = step.tiers as NonNullable<PlanStep['tiers']>;
    expect(tiers.map((t) => t.machines)).toEqual([1]);
    // and the build counts that one machine: a duration the plan does not know is no reason to build nothing
    const lines = plan.buildList.flatMap((l) => [l, ...l.children ?? []]);
    expect(lines.find((l) => l.key === `${MACERATOR}@0`)?.amount).toBe(1);
    expect(plan.cost?.build).toBeGreaterThan(0);

    // no NaN and no Infinity anywhere in the plan, before it is sent and after
    expect(numbers(plan).every(Number.isFinite)).toBe(true);
    const wire = JSON.parse(JSON.stringify(plan)) as Plan;
    expect(numbers(wire).every(Number.isFinite)).toBe(true);
  }, 30_000);

  it('builds and places nothing for a placeholder machine, and draws no power for its energy', async () => {
    const GRINDER = 'ic2:grinder';
    const spec = modSpec([grind('grind-rf', 0, 100), buildMachine(GRINDER)]);
    const pack = withMachine(packFromSpec(spec), modMachine(GRINDER, undefined, { placeholder: true, name: 'Grinder (RF)' }));
    // a handler that runs on RF: the loader gives its recipes no EU, and the map says what it runs on
    const map = pack.maps.get(MACERATE);
    expect(map).toBeDefined();
    if (map !== undefined) map.energy = ENERGY_UNIT.RF;

    const plan = await planLine(pack, settings(3), emptyContext());
    expect(plan.status).toBe('ok');

    const step = stepFor(plan, 'grind-rf');
    expect(step.machine).toMatchObject({ machineId: GRINDER, mteId: NO_MTE_ID, name: 'Grinder (RF)', tier: 0 });
    // a machine with no tier runs a recipe that draws no EU, and non-EU energy adds nothing to the power total
    expect([step.euPerTick, plan.power.peakEUt]).toEqual([0, 0]);

    // no build cost: neither a machine line, nor a build step, nor a raw cost
    const lines = plan.buildList.flatMap((l) => [l, ...l.children ?? []]);
    expect(lines.some((l) => l.key === `${GRINDER}@0`)).toBe(false);
    expect(plan.buildSteps.filter((b) => b.kind === 'place')).toEqual([]);
    expect(plan.cost?.build).toBe(0);
    expect(plan.steps.some((s) => s.handCraft)).toBe(false);

    // and no layout unit: nothing stands in the world
    const { units, warnings } = unitsFromPlan(pack, plan);
    expect(units.map((u) => u.stepId)).not.toContain(step.id);
    expect(warnings.some((w) => w.code === 'unknown_machine')).toBe(false);
  }, 30_000);
});
