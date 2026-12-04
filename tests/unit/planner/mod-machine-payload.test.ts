// A machine outside `gt` and `mc` in a plan and its build list (multi-mod phase 2, M3a): the server fills `machineId` on
// every machine it sends and keeps `mteId` for the old clients with `mteIdOr`, so a line that runs on, say,
// 'ic2:macerator' serialises and is served without throwing. Nothing here is game data.

import { describe, expect, it } from 'vitest';
import { V } from '../../../src/shared/gt/tiers.ts';
import { NO_MTE_ID } from '../../../src/shared/ids.ts';
import { defaultSettings } from '../../../src/shared/project/apply-op.ts';
import { emptyContext, planLine } from '../../../src/server/planner/plan.ts';
import type { BomLine, BomMachine, PlanStep, StepTier } from '../../../src/shared/types/plan.ts';
import type { Machine, Pack } from '../../../src/shared/types/pack.ts';
import { MINI_GT } from '../../helpers/mini-gt.ts';
import { packFromSpec, type PackSpec } from '../../helpers/pack-spec.ts';

/** The mod machine, its map, and the one good its one recipe makes. */
const MACERATOR = 'ic2:macerator';
const MACERATE = 'ic2.macerate';
const GRAIN = 't:grain@0';

/** Mini-GT plus the map `ic2.macerate` with one recipe (`mace-grain`, the mod Macerator's only machine) and the crafting
 *  recipe that builds that machine from an iron plate and one of the good the Macerator makes — so the plan's build list
 *  runs a job on the machine it is adding, and names it in the breakdown too. */
function maceratorSpec(): PackSpec {
  return {
    ...structuredClone(MINI_GT),
    items: [...(MINI_GT.items ?? []), { key: GRAIN, name: 'Iron Grain' }],
    maps: [...(MINI_GT.maps ?? []), { id: MACERATE, name: 'Macerator' }],
    recipes: [
      ...(MINI_GT.recipes ?? []),
      { id: 'mace-grain', map: MACERATE, in: [['t:iron_ingot@0', 1]], out: [[GRAIN, 1]], eut: 16, dur: 100 },
      { id: 'make-macerator', map: 'crafting', in: [['t:iron_plate@0', 1], [GRAIN, 1]], out: [[`${MACERATOR}@0`, 1]] },
    ],
  };
}

/**
 * `packFromSpec` names machines by mteId, so the test adds the mod machine the way the loader does a `/2` line with a
 * namespace (`load.ts` `readMachines`): id `ic2:macerator`, no entry in `machineByMteId`, which only GT machines join.
 */
function withMacerator(pack: Pack): Pack {
  const machine: Machine = {
    id: MACERATOR, mteId: 0, metaName: 'ic2.macerator', name: 'Macerator', cls: 'ic2.common.Macerator',
    itemKey: `${MACERATOR}@0`, kind: 'basic', maps: [MACERATE], tier: 1, voltage: V[1],
  };
  pack.machines.set(MACERATOR, machine);
  pack.machinesByMap.set(MACERATE, [MACERATOR]);
  return pack;
}

/** Every line of the build list and its breakdown, top level first. */
function everyLine(lines: readonly BomLine[]): BomLine[] {
  return lines.flatMap((l) => [l, ...everyLine(l.children ?? [])]);
}

describe('a machine outside gt and mc', () => {
  it('carries its namespaced id on the step and in the build list', async () => {
    const pack = withMacerator(packFromSpec(maceratorSpec()));
    const plan = await planLine(pack, { ...defaultSettings(), target: GRAIN, tier: 1, amount: 10 }, emptyContext());
    expect(plan.status).toBe('ok');

    const step = plan.steps.find((s) => s.recipeId === 'mace-grain') as PlanStep;
    expect(step).toBeDefined();
    expect(step.machine).toMatchObject({ machineId: MACERATOR, mteId: NO_MTE_ID, name: 'Macerator', tier: 1 });
    // every machine of the payload says which machine it is, and its legacy number is the one for "no GT tile"
    const tiers = step.tiers as StepTier[];
    expect(tiers.map((t) => [t.machineId, t.mteId])).toEqual([[MACERATOR, NO_MTE_ID]]);

    // the build list adds the machine, and the job that grinds its own grain runs on it
    const lines = everyLine(plan.buildList);
    expect(lines.some((l) => l.key === `${MACERATOR}@0`)).toBe(true);
    const job = lines.find((l) => typeof l.made?.machine === 'object');
    const bom = job?.made?.machine as BomMachine;
    expect(job?.key).toBe(GRAIN);
    expect(bom).toMatchObject({ machineId: MACERATOR, mteId: NO_MTE_ID, name: 'Macerator', tier: 1 });

    // and the whole plan serialises for the wire
    const wire = JSON.parse(JSON.stringify(plan)) as { steps: Array<{ recipeId: string; machine: { mteId: number; machineId?: string } }> };
    expect(wire.steps.find((s) => s.recipeId === 'mace-grain')?.machine).toMatchObject({ machineId: MACERATOR, mteId: NO_MTE_ID });
  }, 30_000);
});
