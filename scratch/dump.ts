import { posKey } from '../src/shared/layout/geometry.ts';
import { lossLine, SUPPLY_TIER } from '../tests/helpers/power-loss.ts';
import { runX } from '../src/server/layout/internal.ts';

const [n, mode] = [Number(process.argv[2] ?? 20), (process.argv[3] ?? 'ae2') as 'direct'|'routed'|'ae2'|'enderio'];
const { placement, internal } = await lossLine(n, mode);
const { size, spineZ, headX, tailX, firstX } = placement;
console.log(`size=${size.join('x')} spineZ=${spineZ} headX=${headX} firstX=${firstX} tailX=${tailX}`);
console.log('units:');
for (const u of placement.units.filter(u=>u.electric)) console.log(`  ${u.name} tier=${u.tier} at=${u.at.join(',')} row=${u.row} port=${u.ports.power!.join(',')}`);
console.log('cables:', internal.cables.map(c=>`t${c.tier}:${c.cable.name} cells=${c.cells} runs=${c.runs}`).join(' '));
console.log('tiers loss:', JSON.stringify(internal.tiers));
console.log('lossEUt', internal.lossEUt, 'stages', JSON.stringify(internal.stages));
const byRole = new Map<string, number>();
for (const b of internal.blocks) byRole.set(b.role, (byRole.get(b.role) ?? 0) + 1);
console.log('internal blocks', JSON.stringify(Object.fromEntries(byRole)));
// ascii map of y=0
const w = size[0], l = size[2];
const at = new Map(internal.blocks.map(b => [posKey(b.pos), b]));
const machineAt = new Map(placement.blocks.map(b => [posKey(b.pos), b]));
for (let z = 0; z < l; z++) {
  let row = `z=${z}: `;
  for (let x = 0; x < w; x++) {
    const b = at.get(posKey([x,0,z])) ?? machineAt.get(posKey([x,0,z]));
    if (!b) { row += '.'; continue; }
    row += b.role === 'cable' ? (b.label.includes('Tin') ? 't' : b.label.includes('Annealed') ? 'c' : '?')
      : b.role === 'transformer' ? 'T'
      : b.role === 'machine' ? 'M'
      : b.role === 'chest' ? 'C'
      : b.role === 'hatch' ? 'H'
      : b.role === 'ghost' ? 'g'
      : b.role === 'pipe' ? 'p'
      : b.role === 'conduit' ? 'd'
      : b.role === 'bus' ? 'B'
      : b.role === 'cover' ? 'v'
      : b.role === 'spine' ? '#' : b.role[0]!;
  }
  console.log(row);
}
console.log('warnings', [...new Set(internal.warnings.map(w=>w.code))].join(','));
