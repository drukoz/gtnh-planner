import { posKey } from '../src/shared/layout/geometry.ts';
import { lossLine } from '../tests/helpers/power-loss.ts';
const { placement, internal } = await lossLine(Number(process.argv[2] ?? 20), process.argv[3] ?? 'routed');
const near = internal.blocks.filter((b) => Math.abs(b.pos[0] - 11) <= 2 && b.pos[1] >= 1);
for (const b of near.sort((a, c) => a.pos[1] - c.pos[1] || a.pos[0] - c.pos[0] || a.pos[2] - c.pos[2]))
  console.log(b.pos.join(','), b.role, JSON.stringify(b.label), b.connections);
console.log('wires has 11,2,2:', new Map(internal.blocks.filter((b) => (b.role === 'cable') || b.role === 'transformer').map((b) => [posKey(b.pos), b])).has(posKey([11, 2, 2])));
