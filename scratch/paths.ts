import { DIRS, posKey, step } from '../src/shared/layout/geometry.ts';
import { lossLine, SUPPLY_TIER } from '../tests/helpers/power-loss.ts';
import { runX } from '../src/server/layout/internal.ts';

const [n, mode] = [Number(process.argv[2] ?? 40), (process.argv[3] ?? 'ae2') as 'direct'|'routed'|'ae2'|'enderio'];
const { placement, internal } = await lossLine(n, mode);
const headX = placement.headX;
const lvX = runX(SUPPLY_TIER, 1, headX);
const cables = new Map(internal.blocks.filter(b => b.role === 'cable' && b.label.includes('Tin')).map(b => [posKey(b.pos), b]));
// transformer rows of the bank
const bank = internal.blocks.filter(b => b.role === 'transformer');
console.log('bank cells', bank.map(b => b.pos.join(',')).join(' '));
const sources = bank.map(b => [b.pos[0]-1, 0, b.pos[2]] as [number,number,number]); // fromTier side? use LV side x+1
const lvSources = bank.map(b => [b.pos[0]+1, 0, b.pos[2]] as [number,number,number]);
console.log('lv sources', lvSources.map(s=>s.join(',')).join(' '));
function distFrom(srcs: [number,number,number][]): Map<string, number> {
  const best = new Map<string, number>();
  for (const s of srcs) {
    const key = posKey(s);
    if (!cables.has(key)) { console.log('source not a cable', key); continue; }
    const seen = new Map<string, number>([[key, 0]]);
    const q = [key];
    for (let i = 0; i < q.length; i++) {
      const k = q[i]!; const d = seen.get(k)!;
      for (let side = 0; side < 6; side++) {
        const nk = posKey(step(k.split(',').map(Number) as [number,number,number], side));
        if (seen.has(nk) || !cables.has(nk)) continue;
        seen.set(nk, d+1); q.push(nk);
      }
    }
    for (const [k, d] of seen) best.set(k, Math.max(best.get(k) ?? 0, d));
  }
  return best;
}
const d = distFrom(lvSources);
const rows: string[] = [];
for (const u of placement.units.filter(u => u.electric)) {
  const key = posKey(u.ports.power!);
  const hops = d.get(key);
  rows.push(`${u.at.join(',')} port ${key} blocks=${hops === undefined ? 'unwired' : hops + 1} amps=${Math.ceil(u.euPerTick / Math.max(1, 32 - (hops ?? 0)))}`);
}
console.log(rows.join('\n'));
console.log('tier loss', JSON.stringify(internal.tiers.find(t=>t.tier===1)));
