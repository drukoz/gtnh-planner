import { measureLoss } from '../tests/helpers/power-loss.ts';
const n = Number(process.argv[2] ?? 40);
const mode = (process.argv[3] ?? 'ae2') as 'ae2';
const { report } = await measureLoss(n, mode);
console.log(`${n} ${mode}: size=${report.size.join('x')} loss=${report.lossEUt} share=${report.share} codes=${report.codes.join('|')}`);
