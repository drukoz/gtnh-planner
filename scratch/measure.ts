import { measureLoss } from '../tests/helpers/power-loss.ts';
const MODES = ['direct', 'routed', 'ae2', 'enderio'] as const;
for (const n of [10, 20, 40] as const) {
  for (const mode of MODES) {
    const { report } = await measureLoss(n, mode);
    console.log(`${n} ${mode}: size=${report.size.join('x')} draw=${report.drawEUt} loss=${report.lossEUt} share=${report.share} cells=${report.cableCells} codes=${report.codes.join('|')}`);
  }
}
