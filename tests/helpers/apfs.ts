// Does this machine do APFS clones? The export clone copies the server folder with `cp -c` (clone.ts), and refuses to
// fall back to a full copy of a 20 GB pack, so the tests that reach that copy can only run on an APFS volume (macOS,
// the platform the planner is developed on). `APFS` says whether they can, so they skip themselves elsewhere.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function probe(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'gp-apfs-'));
  try {
    const src = join(dir, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'a.txt'), 'apfs clone probe\n');
    return spawnSync('cp', ['-c', '-R', src, join(dir, 'dst')]).status === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True where `cp -c -R` clones: an APFS volume, the only filesystem the export clone supports. */
export const APFS: boolean = probe();
