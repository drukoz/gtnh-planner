// The mod profiles (multi-mod phase 2, task N3): the format, what applies to a pack, and the two routes of
// `data/mod-profiles/`. `applyProfiles` runs on a pack made of a spec; `readProfiles` and `writeProfile` on a temporary
// folder (never `data/`); the routes on a test server.

import { mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gtMachineId, NO_MTE_ID } from '../../../src/shared/ids.ts';
import { ENERGY_UNIT, type Machine, type ModProfile, type Pack, type ProcessRate, type Recipe } from '../../../src/shared/types/pack.ts';
import { createApp } from '../../../src/server/app.ts';
import { DEFAULT_CONFIG, modProfilesDir, type AppConfig } from '../../../src/server/config.ts';
import { startServer } from '../../../src/server/http/server.ts';
import { loadPack } from '../../../src/server/pack/load.ts';
import {
  PROFILE_NS, ProfileError, applyProfiles, checkProfile, modProfileHash, packCacheKey, readProfiles, writeProfile,
} from '../../../src/server/pack/profiles.ts';
import { startTestServer, type TestServer } from '../../helpers/test-server.ts';
import { makeNeiDump, type NeiDumpSpec } from '../../helpers/make-nei-dump.ts';
import { packFromSpec, type PackSpec } from '../../helpers/pack-spec.ts';

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), 'gp-profiles-'));
const tmpSync = (): string => mkdtempSync(join(tmpdir(), 'gp-profiles-'));

/**
 * A pack of two processes: `ic2:macerator`, whose recipes an NEI dump contributed (one with no duration known, one RF
 * powered), and `gt.macerator`, GregTech's own (one recipe the export timed, one it could not); a machine the export
 * timed and tiered, and one a mod's, with no facts of its own.
 */
function spec(): PackSpec {
  return {
    exportId: 'prof',
    maps: [
      { id: 'ic2:macerator', name: 'Macerator' },
      { id: 'ic2:compressor', name: 'Compressor' },
      { id: 'gt.macerator', name: 'Pulverization' },
    ],
    machines: [
      { mteId: 1, name: 'Basic Macerator', maps: ['gt.macerator'], tier: 1, amps: 1 },
      { mteId: 2, name: 'Mod Macerator', maps: ['ic2:macerator'] },
    ],
    recipes: [
      { id: 'mod1', map: 'ic2:macerator', source: 'mod', dur: 0, flags: { rateUnknown: true }, meta: { energyUnit: ENERGY_UNIT.EU } },
      { id: 'mod2', map: 'ic2:macerator', source: 'mod', dur: 100, eut: 0, meta: { energyUnit: ENERGY_UNIT.RF, energyPerTick: 5 } },
      { id: 'gt1', map: 'gt.macerator', source: 'gt', dur: 30, eut: 2 },
      { id: 'gt2', map: 'gt.macerator', source: 'gt', dur: 0, eut: 0, flags: { rateUnknown: true } },
    ],
  };
}

const packOf = (): Pack => packFromSpec(spec());
const recipeOf = (pack: Pack, id: string): Recipe => pack.recipeById.get(id)!;
const machineOf = (pack: Pack, id: string): Machine => pack.machines.get(id)!;

/** One file of the `ic2` ns, naming these processes. */
const ic2File = (processes: Record<string, ProcessRate>) => [{ ns: 'ic2', processes }];

describe('applyProfiles', () => {
  it('gives every recipe of a process its ticks and its energy, and names what the process runs on', () => {
    const pack = packOf();
    const warnings: string[] = [];
    const hash = applyProfiles(
      pack, ic2File({ 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } }),
      (m) => warnings.push(m),
    );
    expect(warnings).toEqual([]);
    expect(hash).not.toBe('');
    expect(pack.profilesHash).toBe(hash);
    expect(recipeOf(pack, 'mod1')).toMatchObject({ durationTicks: 300, euPerTick: 2, amps: 1 });
    expect(recipeOf(pack, 'mod1').meta.energyPerTick).toBe(2);
    expect(recipeOf(pack, 'mod2')).toMatchObject({ durationTicks: 300 });
    expect(pack.maps.get('ic2:macerator')!.energy).toBe(ENERGY_UNIT.EU);
  });

  it('clears rateUnknown of a recipe the profile gave a duration, and leaves one it gave none', () => {
    const pack = packOf();
    applyProfiles(pack, ic2File({ 'ic2:macerator': { durationTicks: 300 } }));
    expect(recipeOf(pack, 'mod1').flags.rateUnknown).toBeUndefined();

    const other = packOf();
    applyProfiles(other, ic2File({ 'ic2:macerator': { euPerTick: 3 } }));
    expect(recipeOf(other, 'mod1').flags.rateUnknown).toBe(true);
    expect(recipeOf(other, 'mod1').durationTicks).toBe(0);
  });

  it('keeps the energy of a process that runs on no EU out of euPerTick, and in meta', () => {
    const pack = packOf();
    applyProfiles(pack, ic2File({ 'ic2:macerator': { durationTicks: 200, euPerTick: 40, energy: ENERGY_UNIT.RF } }));
    expect(recipeOf(pack, 'mod1')).toMatchObject({ durationTicks: 200, euPerTick: 0 });
    expect(recipeOf(pack, 'mod1').meta.energyPerTick).toBe(40);
    expect(recipeOf(pack, 'mod1').meta.energyUnit).toBe(ENERGY_UNIT.RF);
    expect(recipeOf(pack, 'mod2').meta.energyPerTick).toBe(40);
  });

  it('lets a recipe entry beat its process entry', () => {
    const pack = packOf();
    applyProfiles(pack, [{
      ns: 'ic2',
      processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } },
      recipes: { mod1: { durationTicks: 200, euPerTick: 9 } },
    }]);
    expect(recipeOf(pack, 'mod1')).toMatchObject({ durationTicks: 200, euPerTick: 9 });
    expect(recipeOf(pack, 'mod1').meta.energyPerTick).toBe(9);
    expect(recipeOf(pack, 'mod2')).toMatchObject({ durationTicks: 300, euPerTick: 2 });
    expect(recipeOf(pack, 'mod2').meta).toMatchObject({ energyPerTick: 2, energyUnit: ENERGY_UNIT.EU });
  });

  it('takes a GregTech recipe only while its rate is unknown, and then on EU', () => {
    const pack = packOf();
    const warnings: string[] = [];
    applyProfiles(pack, [{
      ns: 'gtnh',
      // no `energy`: a GregTech process runs on EU, and a GregTech map names none
      processes: { 'gt.macerator': { durationTicks: 400, euPerTick: 8 } },
      recipes: { gt1: { durationTicks: 5 } },
    }], (m) => warnings.push(m));
    expect(recipeOf(pack, 'gt2')).toMatchObject({ durationTicks: 400, euPerTick: 8 });
    expect(recipeOf(pack, 'gt2').meta.energyPerTick).toBe(8);
    expect(recipeOf(pack, 'gt2').flags.rateUnknown).toBeUndefined();
    // the recipe the export timed stays exactly as the export wrote it, and says so
    expect(recipeOf(pack, 'gt1')).toMatchObject({ durationTicks: 30, euPerTick: 2 });
    expect(warnings.filter((w) => w.includes('gt1'))).toHaveLength(1);
    expect(warnings[0]).toContain('the export read');
  });

  it('fills the facts a machine lacks and never a fact the export read from GregTech', () => {
    const pack = packOf();
    const placeholder: Machine = {
      id: 'ic2:macerator', mteId: NO_MTE_ID, metaName: 'ic2.Macerator', name: 'IC2 Macerator', cls: 'pseudo',
      itemKey: 'ic2:macerator@0', kind: 'other', maps: ['ic2:macerator'], placeholder: true,
    };
    pack.machines.set(placeholder.id, placeholder);
    const warnings: string[] = [];
    applyProfiles(pack, [{
      ns: 'ic2',
      machines: {
        [gtMachineId(1)]: { tier: 5, voltage: 2048, amps: 4, kind: 'multiblock' },
        'ic2:macerator': { tier: 1, voltage: 32, amps: 1, kind: 'basic' },
      },
    }], (m) => warnings.push(m));
    expect(warnings).toEqual([]);
    expect(machineOf(pack, gtMachineId(1))).toMatchObject({ tier: 1, voltage: 32, amps: 1, kind: 'basic' });
    expect(machineOf(pack, 'ic2:macerator')).toMatchObject({ tier: 1, voltage: 32, amps: 1, kind: 'other' });
  });

  it('warns of a name this pack does not have, and of a process that runs no recipe', () => {
    const pack = packOf();
    const warnings: string[] = [];
    applyProfiles(pack, [{
      ns: 'ic2',
      processes: { 'ic2:nope': { durationTicks: 10 }, 'ic2:compressor': { durationTicks: 20 } },
      recipes: { 'nope:1': { durationTicks: 10 } },
      machines: { 'ic2:nope': { tier: 1 } },
    }], (m) => warnings.push(m));
    expect(warnings).toContain('mod profile ic2: processes "ic2:nope" names no process of this pack; it is ignored');
    expect(warnings).toContain('mod profile ic2: recipes "nope:1" names no recipe of this pack; it is ignored');
    expect(warnings).toContain('mod profile ic2: machines "ic2:nope" names no machine of this pack; it is ignored');
    expect(warnings).toContain('mod profile ic2: processes "ic2:compressor" runs no recipe of this pack');
    expect(warnings).toHaveLength(4);
    expect(recipeOf(pack, 'mod1').durationTicks).toBe(0);
  });

  it('applies files by ns, an entry of a later file over an earlier one field by field', () => {
    const pack = packOf();
    const files: ModProfile[] = [
      { ns: 'zz_mod', processes: { 'ic2:macerator': { euPerTick: 7, energy: ENERGY_UNIT.EU } } },
      { ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } } },
    ];
    applyProfiles(pack, files);
    // `ic2` applies first (its ns is the lesser), so `zz_mod`'s 7 EU/t is what stands
    expect(recipeOf(pack, 'mod1')).toMatchObject({ durationTicks: 300, euPerTick: 7 });
    expect(recipeOf(pack, 'mod1').meta.energyPerTick).toBe(7);
  });

  it('is the same pack and the same plan cache key for the same facts however they were written', () => {
    const written: ModProfile[] = [
      {
        ns: 'ic2',
        processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } },
        machines: { [gtMachineId(2)]: { tier: 1 } },
      },
      { ns: 'aaa', recipes: { mod2: { durationTicks: 10 } } },
    ];
    const shuffled: ModProfile[] = [
      { ns: 'aaa', recipes: { mod2: { durationTicks: 10 } } },
      {
        ns: 'ic2',
        machines: { [gtMachineId(2)]: { tier: 1 } },
        processes: { 'ic2:macerator': { energy: ENERGY_UNIT.EU, euPerTick: 2, durationTicks: 300 } },
      },
    ];
    expect(modProfileHash(written)).toBe(modProfileHash(shuffled));
    const changed: ModProfile[] = shuffled.slice(0, 1);
    changed.push({ ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 301, euPerTick: 2, energy: ENERGY_UNIT.EU } } });
    expect(modProfileHash(written)).not.toBe(modProfileHash(changed));
    const first = packOf();
    const second = packOf();
    applyProfiles(first, written);
    applyProfiles(second, shuffled);
    expect(first.profilesHash).toBe(second.profilesHash);
    expect(first.recipes).toEqual(second.recipes);
    expect(first.machines).toEqual(second.machines);
    expect(first.maps).toEqual(second.maps);
    expect(packCacheKey('prof', first.profilesHash)).toBe(packCacheKey('prof', second.profilesHash));
  });

  it('leaves a pack with no profiles as it is, and gives one with profiles a new cache key', () => {
    expect(applyProfiles(packOf(), [])).toBe('');
    const pack = packOf();
    expect(pack.profilesHash).toBeUndefined();
    expect(packCacheKey('prof', pack.profilesHash)).toBe('prof');
    const hash = applyProfiles(pack, ic2File({ 'ic2:macerator': { durationTicks: 300 } }));
    expect(packCacheKey('prof', hash)).toBe(`prof+p${hash}`);
    expect(packCacheKey('prof', hash)).not.toBe(packCacheKey('prof', undefined));
  });
});

describe('checkProfile', () => {
  it('accepts the format and drops a key it has no place for, warning', () => {
    const warnings: string[] = [];
    const profile = checkProfile('ic2', {
      ns: 'ic2',
      processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: 1, dur: 300 } },
      recipes: { mod1: { durationTicks: 200 } },
      machines: { [gtMachineId(2)]: { tier: 1, kbps: 4 } },
      procses: {},
    }, (m) => warnings.push(m));
    expect(profile).toEqual({
      ns: 'ic2',
      processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } },
      recipes: { mod1: { durationTicks: 200 } },
      machines: { [gtMachineId(2)]: { tier: 1 } },
    });
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).toContain('"procses"');
    expect(warnings.join('\n')).toContain('"dur"');
    expect(warnings.join('\n')).toContain('"kbps"');
  });

  it('refuses a file that is no object, an ns that names no file, and a field of the wrong kind', () => {
    expect(() => checkProfile('ic2', [])).toThrow(ProfileError);
    expect(() => checkProfile('ic2', { ns: 'ic2 ' })).toThrow(/must name the file/);
    expect(() => checkProfile('ic2', { ns: 'other' })).toThrow(/must name the file/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: [] })).toThrow(/"processes" must be an object/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: { a: 1 } })).toThrow(/processes\["a"\] must be an object/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: { a: { durationTicks: 0 } } })).toThrow(/durationTicks/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: { a: { durationTicks: 1.5 } } })).toThrow(/durationTicks/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: { a: { energy: 7 } } })).toThrow(/energy/);
    expect(() => checkProfile('ic2', { ns: 'ic2', processes: { a: { euPerTick: -1 } } })).toThrow(/euPerTick/);
    expect(() => checkProfile('ic2', { ns: 'ic2', machines: { a: { tier: 99 } } })).toThrow(/tier/);
    expect(() => checkProfile('ic2', { ns: 'ic2', machines: { a: { kind: 'reactor' } } })).toThrow(/kind/);
  });
});

describe('readProfiles and writeProfile', () => {
  it('reads the folder by ns, skipping a bad file whole with a warning', async () => {
    const dir = join(await tmp(), 'mod-profiles');
    await mkdir(dir);
    await writeFile(join(dir, 'ic2.json'), JSON.stringify({ ns: 'ic2', recipes: { mod1: { durationTicks: 200 } } }));
    await writeFile(join(dir, 'aaa.json'), JSON.stringify({ ns: 'aaa' }));
    await writeFile(join(dir, 'broken.json'), '{ "ns": "broken", ');
    await writeFile(join(dir, 'wrong.json'), JSON.stringify({ ns: 'other' }));
    await writeFile(join(dir, 'Bad_Name.json'), '{}');
    await writeFile(join(dir, 'notes.txt'), 'not a profile');
    const warnings: string[] = [];
    const profiles = await readProfiles(dir, (m) => warnings.push(m));
    expect(profiles.map((p) => p.ns)).toEqual(['aaa', 'ic2']);
    expect(profiles[1]).toEqual({ ns: 'ic2', recipes: { mod1: { durationTicks: 200 } } });
    expect(warnings.filter((w) => w.includes('broken'))).toHaveLength(1);
    expect(warnings.filter((w) => w.includes('the file is ignored'))).toHaveLength(2);
    expect(warnings.filter((w) => w.includes('name must be <ns>.json'))).toHaveLength(1);
    expect(warnings.join('\n')).not.toContain('notes.txt');
  });

  it('is no profiles at all when the folder is not there', async () => {
    expect(await readProfiles(join(await tmp(), 'mod-profiles'))).toEqual([]);
  });

  it('writes <ns>.json and nothing else, and reads back what it wrote', async () => {
    const dir = join(await tmp(), 'mod-profiles');
    const profile: ModProfile = { ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: ENERGY_UNIT.EU } } };
    await writeProfile(dir, 'ic2', profile);
    expect(await readdir(dir)).toEqual(['ic2.json']);
    expect(JSON.parse(await readFile(join(dir, 'ic2.json'), 'utf8'))).toEqual(profile);
    await writeProfile(dir, 'ic2', { ns: 'ic2' });
    expect(await readdir(dir)).toEqual(['ic2.json']);
    expect(await readProfiles(dir)).toEqual([{ ns: 'ic2' }]);
  });
});

describe('loadPack with a profile folder', () => {
  const dump: NeiDumpSpec = {
    items: [{ id: 'modA:powder', m: 0, dn: 'Mod Powder' }],
    handlers: [{ id: 'moda:pulverizer', handler: 'moda.client.PulverizerHandler', mod: 'ModA', dn: 'Mod Pulverizer', energy: 2, catalysts: [], recipes: 1 }],
    recipes: [{ handler: 'moda:pulverizer', in: [], out: [[0, 1]], fin: [], fout: [], eut: 5 }],
  };
  const applied = [{ ns: 'ic2', processes: { 'moda:pulverizer': { durationTicks: 300, euPerTick: 2 } } }];

  it('applies the profiles to the pack it loads, and warns of a file it skipped', async () => {
    const dir = await tmp();
    const dumpDir = await makeNeiDump(join(dir, 'dump'), dump);
    const profiles = join(dir, 'mod-profiles');
    await mkdir(profiles);
    await writeFile(join(profiles, 'ic2.json'), JSON.stringify(applied[0]));
    await writeFile(join(profiles, 'broken.json'), 'nope');
    const pack = await loadPack(dumpDir, profiles);
    expect(pack.profilesHash).toBe(modProfileHash(applied));
    const mod = pack.recipes.find((r) => r.source === 'mod')!;
    expect(mod.flags.rateUnknown).toBeUndefined();
    expect(mod).toMatchObject({ durationTicks: 300, euPerTick: 0 });
    expect(mod.meta).toMatchObject({ energyPerTick: 2, energyUnit: ENERGY_UNIT.RF });
    expect((pack.warnings ?? []).filter((w) => w.includes('broken'))).toHaveLength(1);
    // without the folder, the same dump loads as it did before profiles existed
    const plain = await loadPack(dumpDir);
    expect(plain.profilesHash).toBeUndefined();
    expect(plain.recipes.find((r) => r.source === 'mod')!.flags.rateUnknown).toBe(true);
  });
});

describe('GET and PUT /api/mod-profiles', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startTestServer({ pack: packFromSpec(spec()) });
  });
  afterAll(async () => {
    await s.close();
  });

  const put = (ns: string, body: unknown, init: { cookie?: string | null } = {}) =>
    s.request(`/api/mod-profiles/${ns}`, { method: 'PUT', body, ...init });

  it('writes a profile and answers it back, warnings of its own keys included', async () => {
    const r = await put('ic2', {
      ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: 1 } }, notes: 'from the Packs page',
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      ns: 'ic2',
      profile: { ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: 1 } } },
      warnings: ['mod profile ic2 has no key "notes" (known: ns, processes, recipes, machines); it is ignored'],
    });
    expect(await readFile(join(s.dir, 'data', 'mod-profiles', 'ic2.json'), 'utf8')).toContain('"durationTicks": 300');
    const got = await s.request('/api/mod-profiles');
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({
      profiles: [{ ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: 1 } } }],
      warnings: [],
    });
  });

  it('answers 400 for a name that is no ns, a body the format refuses and a body that is no JSON', async () => {
    expect((await put('IC2', { ns: 'IC2' })).status).toBe(400);
    expect((await put('ic2', { ns: 'other' })).status).toBe(400);
    const bad = await put('ic2', { ns: 'ic2', processes: { 'ic2:macerator': { energy: 9 } } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'bad-profile' });
    const noJson = await s.request('/api/mod-profiles/ic2', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{' });
    expect(noJson.status).toBe(400);
    // nothing of a refused profile reached the folder: it still holds the one good file
    const info = await (await s.request('/api/mod-profiles')).json();
    expect(info.warnings).toEqual([]);
    expect(info.profiles).toEqual([{ ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300, euPerTick: 2, energy: 1 } } }]);
  });

  it('asks for the session like the other pack routes, and answers before there is an export', async () => {
    expect((await s.request('/api/mod-profiles', { cookie: null })).status).toBe(401);
    expect((await put('ic2', { ns: 'ic2' }, { cookie: null })).status).toBe(401);
    const none = await startTestServer({ pack: null });
    const got = await none.request('/api/mod-profiles');
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ profiles: [], warnings: [] });
    await none.close();
  });
});

describe('PUT /api/mod-profiles/:ns reloads the pack', () => {
  it('makes the next app.pack() load the export, with the profile folder, again', async () => {
    const dir = tmpSync();
    const config: AppConfig = { ...DEFAULT_CONFIG, dataDir: join(dir, 'data'), activeExportId: 'prof', requirePassword: false };
    let loads = 0;
    let profilesDir: string | undefined;
    const app = createApp(config, {
      loadPack: async (_exportDir, profiles) => {
        loads++;
        profilesDir = profiles;
        return packFromSpec(spec());
      },
    });
    const server = await startServer(app, { port: 0, host: '127.0.0.1', staticDir: join(dir, 'no-client') });
    try {
      await app.pack();
      expect(loads).toBe(1);
      expect(profilesDir).toBe(modProfilesDir(config));
      const r = await fetch(`${server.url}/api/mod-profiles/ic2`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300 } } }),
      });
      expect(r.status).toBe(200);
      expect(loads).toBe(1);
      await app.pack();
      expect(loads).toBe(2);
      // and the file that load reads says what the route was asked
      const written = await readProfiles(modProfilesDir(config));
      const pack = packOf();
      expect(applyProfiles(pack, written)).toBe(modProfileHash([{ ns: 'ic2', processes: { 'ic2:macerator': { durationTicks: 300 } } }]));
      expect(recipeOf(pack, 'mod1').durationTicks).toBe(300);
    } finally {
      await server.close();
      app.db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks the name against PROFILE_NS', () => {
    expect(PROFILE_NS.test('ic2')).toBe(true);
    expect(PROFILE_NS.test('thaumic_energistics')).toBe(true);
    expect(PROFILE_NS.test('IC2')).toBe(false);
    expect(PROFILE_NS.test('ic2-extra')).toBe(false);
    expect(PROFILE_NS.test('ic2.json')).toBe(false);
  });
});
