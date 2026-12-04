import { DIRS, posKey, step } from '../src/shared/layout/geometry.ts';
import { lossLine } from '../tests/helpers/power-loss.ts';

const [n, mode] = [Number(process.argv[2] ?? 20), process.argv[3] ?? 'routed'];
const { plan, placement, internal } = await lossLine(n, mode);
const label = internal.cables.find((c) => c.tier === 1)!.cable.name;
const wires = new Map(internal.blocks.filter((b) => (b.role === 'cable' && b.label === label) || b.role === 'transformer').map((b) => [posKey(b.pos), b]));
const runX = 1;
console.log('label', label, 'headX', placement.headX, 'transformers',
  internal.blocks.filter((b) => b.role === 'transformer').map((b) => b.pos.join(',')).join(' | '));
for (const u of placement.units.filter((u) => u.electric)) {
  const from = u.ports.power!;
  const seen = new Set<string>([posKey(from)]);
  let queue = [from];
  let bank = -1, run = -1;
  const comp: string[] = [];
  for (let hops = 0; queue.length > 0; hops++) {
    const next: typeof queue = [];
    for (const p of queue) {
      comp.push(p.join(','));
      if (bank < 0 && wires.get(posKey(p))?.role === 'transformer') bank = hops;
      if (run < 0 && p[0] === runX && p[1] === 0) run = hops;
      const b = wires.get(posKey(p));
      if (b === undefined) continue;
      for (let s = 0; s < DIRS.length; s++) {
        const q = step(p, s);
        if (!seen.has(posKey(q))) { seen.add(posKey(q)); next.push(q); }
      }
    }
    queue = next;
  }
  console.log(u.name.padEnd(22), 'port', from.join(','), 'bank', bank, 'run', run, 'cells', comp.length);
  if (bank < 0 && run < 0) console.log('   comp:', comp.join(' '));
}
