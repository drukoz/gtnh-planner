import { lossLine, measureLoss } from '../tests/helpers/power-loss.ts';
const MODES = ['direct', 'routed', 'ae2', 'enderio'] as const;
for (const n of [10, 20, 40] as const) {
  for (const mode of MODES) {
    const { placement, layout, internal } = await lossLine(n, mode);
    const maxY = Math.max(...layout.blocks.map((b) => b.pos[1]));
    const minY = Math.min(...layout.blocks.map((b) => b.pos[1]));
    const tf = layout.blocks.filter((b) => b.role === 'transformer');
    const hi = tf.filter((b) => b.pos[1] > 0).length;
    const { report } = await measureLoss(n, mode);
    console.log(`${n} ${mode}: placement=${placement.size.join('x')} layout.size=${layout.size.join('x')} y=${minY}..${maxY} tf=${tf.length} tfAboveFloor=${hi} report.size=${report.size.join('x')} share=${report.share}`);
  }
}
