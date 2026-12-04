// RUK-510 (W2): a line keeps its power hookup when the power head in the middle of it cannot be reached. `buildLocal`
// lays every line with its head at the west end and, for lines of 4 or more units, again with the head in the middle,
// and keeps the middle head for its loss (RUK-507). The hookup is only routed after the site is chosen, and on a line
// too long for the ground round its base the middle head's power hookup finds no route where the west head's routes:
// `layoutLine` then lays the west-end line `buildLocal` kept on the ground, keeps it when that hookup routes, and says
// so with `power_head_moved`. The first test pins the 48-machine ae2 line of the loss harness, where this happens. The
// second pins that every standard line is untouched — its layout hashed, its head as RUK-508 chose it, no new warning.
// The third pins the case where neither head routes (no world knowledge, so the hookup is a guide for both): the middle
// head is kept, so the fallback comes from routing and not from the length of the line.

import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { layoutLine } from '../../../src/server/layout/layout.ts';
import type { Layout } from '../../../src/shared/types/layout.ts';
import type { LogisticsMode } from '../../../src/shared/types/plan.ts';
import type { Placement } from '../../../src/server/layout/arrange.ts';
import type { InternalResult } from '../../../src/server/layout/internal.ts';
import { layoutPack, makeProject } from '../../helpers/layout-fixtures.ts';
import { lossLine, lossPlan, lossScan } from '../../helpers/power-loss.ts';

/** A layout as one string, hashed (the fingerprint style of `src/server/planner/basis.ts`). */
function fingerprint(layout: Layout): string {
  return createHash('sha1').update(JSON.stringify(layout)).digest('hex').slice(0, 16);
}

/** The warnings of a hookup that found no free route, by kind (`noPathWarning` in `hookups.ts`). */
function noPathFor(layout: Layout, kind: 'power' | 'logistics'): string[] {
  return layout.warnings.filter((w) => w.code === 'no_path' && w.text.includes(`for the ${kind} hookup`)).map((w) => w.text);
}

/** The 12 standard lines (RUK-508): the head the branch gives each, and the hash of the layout it laid there. */
const STANDARD: Array<{ n: number; mode: LogisticsMode; headX: number; sha: string }> = [
  { n: 10, mode: 'direct', headX: 0, sha: 'cae5667b649acd25' },
  { n: 10, mode: 'routed', headX: 0, sha: 'cfa1a2e68f6fb583' },
  { n: 10, mode: 'ae2', headX: 0, sha: 'd113fda7d8851465' },
  { n: 10, mode: 'enderio', headX: 0, sha: 'dbb1730fc5559665' },
  { n: 20, mode: 'direct', headX: 0, sha: 'd3523d076d7c0d34' },
  { n: 20, mode: 'routed', headX: 0, sha: 'edc136386015bc93' },
  { n: 20, mode: 'ae2', headX: 16, sha: 'b5e20badf7606564' },
  { n: 20, mode: 'enderio', headX: 0, sha: 'ab4cc473b90823f4' },
  { n: 40, mode: 'direct', headX: 7, sha: '8991d932ff222b72' },
  { n: 40, mode: 'routed', headX: 17, sha: '064aa95c71f4c55c' },
  { n: 40, mode: 'ae2', headX: 40, sha: 'a0d94258e5ce37ed' },
  { n: 40, mode: 'enderio', headX: 7, sha: 'e62541736c89d0b8' },
];

describe('power head fallback (W2)', () => {
  it('lays the west head when the middle head\'s power hookup finds no route', { timeout: 30_000 }, async () => {
    const { layout, placement } = await lossLine(48, 'ae2');
    // the 48-machine line is the shortest harness line the middle head cannot route: the west head's hookup routes
    expect(placement.headX, 'headX').toBe(0);
    const power = layout.hookups.find((h) => h.kind === 'power')!;
    expect(power.found, 'power hookup routed').toBe(true);
    expect(power.path.length, 'power hookup length').toBe(19);
    expect(noPathFor(layout, 'power'), 'power no_path').toEqual([]);
    expect(layout.warnings.filter((w) => w.code === 'power_head_moved').map((w) => w.text), 'power_head_moved').toEqual([
      'The power hookup found no free route to the power head in the middle of the line: the head stands at its west '
      + 'end, where the hookup routes, and the line loses what a head in the middle would have saved',
    ]);
    // the warning is pinned at the site, as the other warnings about where the line stands are
    const moved = layout.warnings.find((w) => w.code === 'power_head_moved')!;
    expect(layout.pins.filter((p) => p.kind === 'warning' && p.text === moved.text).length, 'power_head_moved pin').toBe(1);
    // the head the west end gives up is the loss a middle head would have saved: the line pays for the route
    expect(layout.loss?.totalEUt, 'loss').toBe(78_897);
    // the logistics hookup is the line's own affair and routes as it did before
    expect(noPathFor(layout, 'logistics').length, 'logistics no_path').toBe(1);
  });

  it('leaves every standard line exactly as it was', async () => {
    for (const l of STANDARD) {
      const { layout, placement } = await lossLine(l.n, l.mode);
      expect(placement.headX, `${l.n} ${l.mode}: headX`).toBe(l.headX);
      expect(fingerprint(layout), `${l.n} ${l.mode}: layout`).toBe(l.sha);
      expect(layout.warnings.some((w) => w.code === 'power_head_moved'), `${l.n} ${l.mode}: power_head_moved`).toBe(false);
    }
  });

  it('keeps the middle head when neither head routes', async () => {
    for (const n of [20, 40]) {
      // no `readArea`: the ground is unknown, so neither head's hookup can route and both are guides
      const seen: Array<{ placement: Placement; internal: InternalResult }> = [];
      const layout = await layoutLine(layoutPack(), lossPlan(n), lossScan('ae2'),
        makeProject({ logistics: 'ae2', placement: { origin: [20, 64, 10], rotation: 0 } }), { localLine: (line) => { seen.push(line); } });
      expect(seen[0]!.placement.headX > 0, `${n}: headX`).toBe(true);
      expect(layout.warnings.some((w) => w.code === 'power_head_moved'), `${n}: power_head_moved`).toBe(false);
      expect(noPathFor(layout, 'power').length, `${n}: power no_path`).toBe(1);
    }
  });
});
