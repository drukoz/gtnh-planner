import { lossLine } from '../tests/helpers/power-loss.ts';
const MODES = ['direct', 'routed', 'ae2', 'enderio'] as const;
for (const n of [10, 20, 40] as const) {
  for (const mode of MODES) {
    const { placement, layout } = await lossLine(n, mode);
    const tf = layout.blocks.filter((b) => b.role === 'transformer').length;
    console.log(`${n} ${mode}: headX=${placement.headX} size=${placement.size.join('x')} loss=${layout.loss?.totalEUt} tf=${tf} headMoved=${layout.warnings.some((w)=>w.code==='power_head_moved')}`);
  }
}
