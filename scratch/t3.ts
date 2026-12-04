import { layoutLine } from '../src/server/layout/layout.ts';
import { layoutPack, makeProject } from '../tests/helpers/layout-fixtures.ts';
import { lossPlan, lossScan } from '../tests/helpers/power-loss.ts';

for (const n of [20, 40]) {
  const seen: Array<{ placement: { headX: number; size: number[] }; internal: { lossEUt: number } }> = [];
  const layout = await layoutLine(layoutPack(), lossPlan(n), lossScan('ae2'),
    makeProject({ logistics: 'ae2', placement: { origin: [20, 64, 10], rotation: 0 } }), { localLine: (line) => { seen.push(line as never); } });
  console.log(`n=${n} seen=${seen.length} headX=${seen[0]?.placement.headX} size=${seen[0]?.placement.size.join('x')} `
    + `headMoved=${layout.warnings.some((w) => w.code === 'power_head_moved')} loss=${JSON.stringify(layout.loss)}`);
}
