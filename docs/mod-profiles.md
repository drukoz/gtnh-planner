# Mod profiles: rates and machine facts as data

Written for the group. A **mod profile** is a small JSON file that tells the planner numbers it cannot read out of your
pack by itself: how long a mod's process takes, what it runs on, and what tier one of its machines is. You write the
file, the planner applies it while it loads the pack, and no code and no new release is involved.

The code is `src/server/pack/profiles.ts`; it is applied in `src/server/pack/load.ts`; the tests are
`tests/unit/pack/profiles.test.ts`. This page is the format's reference.

## 1. What it is for

The recipe export reads GregTech's own recipes exactly, and everything else through NEI. NEI lists a mod process and its
ingredients, but not always how long a recipe runs and not always what it consumes per tick. Such a recipe arrives with
**0 ticks** and the flag `rateUnknown`, and the planner has no honest machine count for it — a line through that process
is then planned on a rate of free time.

A profile names the real numbers, and the line is planned with real machines. The same file can give a mod's machines
the facts the export cannot know for a mod tile: its voltage tier, amps and what kind of machine it is.

## 2. Where the files live

One file per mod, in `data/mod-profiles/`, named `<ns>.json`, where `<ns>` is the mod's lower-case namespace:

```
data/mod-profiles/
  ic2.json
  thaumic_energistics.json
```

`<ns>` is `[a-z][a-z0-9_]*` — `ic2`, `bare_man_petals`, `thaumic_energistics`. `IC2.json`, `ic2-extra.json` and
`ic2.json.txt` are not names and are ignored with a warning.

The folder is optional: no folder means no profiles, and the planner loads the pack exactly as it did before. It moves
with `dataDir` in `data/config.json`, as the exports, the cache and the database do.

The profiles are read every time the pack loads: when the server starts, and after a new export. **A file you edited by
hand takes effect when you restart the planner** — the `PUT` route of §6 loads the pack on the spot.

## 3. The file

Four keys. `ns` must name the file, and is the only one you must write; the three sections are each a set of entries
keyed by id.

```json
{
  "ns": "ic2",
  "processes": {
    "ic2:macerator": { "durationTicks": 300, "euPerTick": 2, "energy": 1 }
  },
  "recipes": {
    "9f3c1a7d0b5e4c21": { "durationTicks": 200 }
  },
  "machines": {
    "ic2:macerator": { "tier": 1, "voltage": 32, "amps": 1 }
  }
}
```

That file says: every IC2 macerator recipe takes 300 ticks (15 seconds) at 2 EU per tick, on EU; that one recipe takes
200 ticks instead; and the IC2 macerator block is a 32 V, 1 A tier 1 machine.

| Key | On each entry | Meaning |
| --- | --- | --- |
| `processes` | `durationTicks` | ticks one run takes, 1 and up |
| | `euPerTick` | energy per tick, 0 and up (a number, fractions allowed) |
| | `energy` | what the process runs on — the numbering below |
| `recipes` | `durationTicks`, `euPerTick` | the same two, for one recipe of the process |
| `machines` | `tier`, `voltage`, `amps`, `kind` | the machine's facts: tier 0…14, voltage 1 and up, amps 1…1024, `kind` one of `basic`, `multiblock`, `steam`, `generator`, `boiler`, `turbine`, `battery_buffer`, `transformer`, `cable`, `fluid_pipe`, `item_pipe`, `hatch`, `casing`, `other` |

`energy` is the planner's numbered energy unit, the same numbering NEI exports use:

| `energy` | runs on |
| --- | --- |
| 0 | nothing (a hand recipe, a workbench) |
| 1 | **EU** (GregTech, and most of what the planner plans power for) |
| 2 | RF / MJ (IC2 EU is *not* this; Thermal, Railcraft's and Redpower's RF is) |
| 3 | steam |
| 4 | something else the planner knows only the name of |

Write only the fields you know. `{ "ic2:macerator": { "durationTicks": 300 } }` is a complete and useful profile: it
fills the duration and leaves the energy as the export read it.

## 4. What the numbers do

- **A recipe entry beats the process entry.** The process entry sets the rate of every recipe of that process; a recipe
  entry of the same file, of any file, overrides it for that one recipe, field by field.
- **Files apply by namespace, entries by id.** Two files that name the same process — say your own `ic2.json` and a
  profile a friend sent you — merge field by field, the later namespace (`zz_mod`) winning over the earlier (`ic2`) for
  each field each of them named.
- **Only rates the export could not read are touched.** A recipe an NEI dump contributed (`source: mod`) always takes
  what you write. A GregTech recipe takes it **only while its rate is unknown** — a recipe whose EU/t and duration the
  export read from GregTech is GregTech's own answer, and a `recipes` entry for it is refused with a warning.
- **A duration you write is a duration known**: it clears `rateUnknown`, so the planner plans that recipe's machines
  from then on. A profile that writes only `euPerTick` leaves `rateUnknown` on the recipe.
- **Energy lands where the planner reads it.** Write `euPerTick` on a process with `"energy": 1` and it becomes the
  recipe's EU/t. On a process that runs on RF, steam, "other" or nothing, the planner keeps its EU figures honest: the
  recipe's EU/t stays 0 and your number is kept as the recipe's own per-tick use, on the machine's side of the plan.
  `energy` also replaces what the dump said the process runs on, for the whole process.
- **Machine entries fill, never overwrite.** A tier, voltage, amps or kind the machine already has — because the export
  read it from GregTech — wins over your file. Machine entries exist for the mod tiles the export can only leave a
  placeholder for.
- **Changing a profile changes the plans.** The planner keeps what it worked out about an export between runs; the
  profiles you applied are part of what it keys that on, so after you change a number every project plans afresh, and
  the layouts that were laid from the old plan go stale with it.

## 5. Where to read the ids

- **Process id** — the process's own id: a mod process is named after the NEI handler, `<ns>:<name>` (`ic2:macerator`,
  `bare_man_petals:petalPress`), a GregTech one after its recipe map (`gt.macerator`, `gt.blast_furnace`).
- **Recipe id** — recipes have no stable name, so the planner gives each one an id of 16 hex digits, from the recipe's
  contents. Read it in the planner's own answer for an item: open `GET /api/pack/stuff/<item key>` (the item picker uses
  it, so paste the URL of the page you are looking at) and each producing and consuming recipe is listed under `id`. A
  recipe id is content-made: after a pack update that changes the recipe, the old id names nothing and warns.
- **Machine id** — a GregTech machine is `gt:<mteId>`, the tile id `GET /api/pack` and the Machines list print. A mod
  machine is named after its process (`ic2:macerator`), which is what a machine placeholder from an NEI dump is called.

A name the pack does not have is not an error: the entry is skipped and warns (§6).

## 6. When a file is wrong

Nothing about a profile can break the planner. Each file is checked as it is read, and:

- **a file the format refuses is skipped whole**, and the pack loads as if it were not there: not JSON, not an object, an
  `ns` that names another file, a section that is not a set of entries, a `durationTicks` of `0` or `"300"`, an `energy`
  of 7. The warning names the file and the key.
- **a key the format has no place for is dropped and warns** (`"dur"`, `"ticks"`, a whole `"procses"` section), and the
  rest of the file is applied.
- **an entry of a process, recipe or machine this pack does not have warns and is ignored**; a `processes` entry of a
  process that runs no recipe of this pack warns too, since it changes nothing.

Ask the running planner what it sees — `GET /api/mod-profiles` answers every file it read, by namespace, with the
warnings reading the folder gave. The same warnings go into the pack's own warning list as it loads.

## 7. The two routes, and the Packs page

With the password on (`requirePassword`), both routes need the session like every other pack route.

| Route | What it does |
| --- | --- |
| `GET /api/mod-profiles` | every profile of the folder that read well, by namespace, plus the warnings |
| `PUT /api/mod-profiles/<ns>` | checks the body, writes `<ns>.json` (a temporary file renamed into place, so a crash leaves the old file), loads the pack again, and answers the profile it wrote with its warnings. A body the format refuses answers 400 and changes nothing. |

So a profile can be written from a script:

```sh
curl -s -X PUT http://127.0.0.1:8765/api/mod-profiles/ic2 \
  -H 'content-type: application/json' --cookie "$(/path/to/cookie)" \
  -d '{"ns":"ic2","processes":{"ic2:macerator":{"durationTicks":300,"euPerTick":2,"energy":1}}}'
```

There is **no editor in the interface yet** — write the file by hand, or with a request. The Packs page is expected to
link to one later. Fitting RF and steam power to a line (sizing an engine for a profile's RF/t) is out of scope too:
the planner records those numbers, it does not yet build power for them.
