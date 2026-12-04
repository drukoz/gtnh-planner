// The key a machine of a plan payload is known by in this browser (multi-mod phase 2, M3b). A payload machine keeps an
// `mteId` for every machine, and every machine outside GregTech and the three pseudo machines carries the same
// placeholder (`NO_MTE_ID`, shared/ids.ts), so the number alone cannot tell two of them apart: a list keyed by it shows
// one row where the plan has two, a chooser's two options share one key, and one machine's icon stands for the other.
// Every place here that keys, compares, counts, looks up or names a machine does it by this key instead.
//
// `machineIdOf` (shared/ids.ts) is the same reading of the payload and throws on a machine that names nothing; this one
// answers `unknown:<mteId>` for it, because a plan payload the planner never sent must not cost the page a row.

import { isId, machineIdOfLegacy, nsOf, type MachineId } from '../../shared/ids.ts';

/** The namespace of the key of a machine that names nothing: no machine of any mod has a key in it. */
export const UNKNOWN_MACHINE_NS = 'unknown';

/** The key of a machine a plan payload names by nothing but a mteId with no machine behind it (`NO_MTE_ID` and no `machineId`). */
export function unknownMachineKey(mteId: number): MachineId {
  return `${UNKNOWN_MACHINE_NS}:${mteId}`;
}

/**
 * A machine payload's key (a plan step's `machine`, one of its `reused.others`, a `BomMachine`, a step tier): its
 * `machineId`, which every planner fills from the multi-mod phase on, and for a plan saved before that
 * `machineIdOfLegacy(mteId)` — the same reading as `machineIdOf`. A mteId with no machine behind it and no `machineId`
 * cannot come from the planner; it keys as `unknown:<mteId>` rather than throwing or collapsing into another machine, and
 * so does a `machineId` that is not a well-formed id.
 */
export function machineKeyOf(m: { mteId: number; machineId?: MachineId }): MachineId {
  if (m.machineId !== undefined && isId(m.machineId)) return m.machineId;
  try {
    return machineIdOfLegacy(m.mteId);
  } catch {
    return unknownMachineKey(m.mteId);
  }
}

/** True for the key of `unknownMachineKey`: a machine the plan names by nothing at all. */
export function isUnknownMachineKey(id: MachineId): boolean {
  return nsOf(id) === UNKNOWN_MACHINE_NS;
}
