import { posKey } from '../src/shared/layout/geometry.ts';
import { lossLine } from '../tests/helpers/power-loss.ts';
const [n, mode] = [Number(process.argv[2] ?? 10), (process.argv[3] ?? 'ae2') as 'direct'|'routed'|'ae2'|'enderio'];
const { placement, layout, internal } = await lossLine(n, mode);
const [w, h, l] = placement.size;
console.log(`size=${placement.size.join('x')} headX=${placement.headX} spineZ=${placement.spineZ} y=${h}`);
const at = new Map<string, string>();
for (const b of layout.blocks) {
  const ch = b.role === 'cable' ? (b.label.includes('Tin') ? 't' : b.label.includes('Annealed') ? 'c' : '?')
    : b.role === 'transformer' ? 'T' : b.role === 'machine' ? 'M' : b.role === 'chest' ? 'C' : b.role === 'hatch' ? 'H'
    : b.role === 'spine' ? '#' : b.role === 'pipe' ? 'p' : b.role === 'conduit' ? 'd' : b.role === 'bus' ? 'B'
    : b.role === 'ghost' ? 'g' : b.role[0]!;
  at.set(posKey(b.pos), ch);
}
for (let y = h - 1; y >= 0; y--) {
  for (let z = 0; z < l; z++) {
    let row = `y=${y} z=${z}: `;
    for (let x = 0; x < w; x++) row += at.get(posKey([x, y, z])) ?? '.';
    if (!/[MTCdcpB#]/.test(row)) continue;
    console.log(row);
  }
}
console.log('warnings', [...new Set(layout.warnings.map((x) => x.code))].join(','));
console.log('cables', internal.cables.map((c) => `t${c.tier}:${c.cable.name}x${c.cells}`).join(' '));
