'use strict';
// Runs the FUXA scripts against the relay simulator of ion-lan-simulator, in a stand-in for FUXA's
// server.
//
// The stand-in does with the two files users import what FUXA's server does with them:
//  - It keeps the device file's tags the way FUXA's server device type (FuxaServer) does. Each tag
//    starts at its init value, converted to the tag's type, and $setTag converts again.
//  - It compiles the scripts file the way FUXA's server/runtime/scripts/msm.js does: one CommonJS
//    module compiled from <server>/runtime/scripts/msm-scripts.js, each script an async function,
//    with $getTagId, $getTag and $setTag as globals.
// Then it runs the scripts against a simulated iON Circuits relay and checks the tags and the
// simulator. Each test also checks that the scripts named only tags the device file has, and
// sent the relay only the requests the drivers may send. The tests run only when
// ION_LAN_SIMULATOR names the simulator script, simulator/ion_sim.py of ion-lan-simulator (ion-lan-js
// has it as a submodule), and @ionelectricity/lan 0.3 is installed in this repository's
// node_modules, which FUXA's server gets as its package. The simulator needs Python 3: python3, or
// the interpreter that PYTHON names.
//
//   npm install --no-save /path/to/ion-lan-js/ionelectricity-lan-0.3.0.tgz
//   ION_LAN_SIMULATOR=/path/to/ion-lan-js/ion-lan-simulator/simulator/ion_sim.py node --test test/scripts.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const support = require('./support');

const { ALLOWED_REQUESTS, control, relayState, request, sleep, waitFor } = support;
const { CHANNELS, GROUPS } = require('../src/device');
const ROOT = path.join(__dirname, '..');
const SIMULATOR = process.env.ION_LAN_SIMULATOR;

/** The folder of @ionelectricity/lan as npm installed it in this repository, or null. */
function installedPackage() {
  try {
    return path.dirname(require.resolve('@ionelectricity/lan/package.json', { paths: [ROOT] }));
  } catch {
    return null;
  }
}
const ION_LAN_PACKAGE = installedPackage();
const skip = !SIMULATOR ? 'ION_LAN_SIMULATOR names no simulator script'
  : !ION_LAN_PACKAGE ? '@ionelectricity/lan is not installed here: npm install --no-save its .tgz file' : false;
const startRelay = (args) => support.startRelay(SIMULATOR, args);

// How FUXA converts a value to a tag's type: parseValue in server/runtime/devices/device-utils.js,
// and the same rules in _parseValue in server/runtime/devices/fuxaserver/index.js (FUXA 1.3.5).
// A string tag keeps the value as it is.
function parseValue(value, type) {
  if (type === 'number') return parseFloat(value);
  if (type === 'boolean') {
    if (value === null || value === undefined || value === '') return false;
    if (typeof value === 'string') {
      const lower = value.toLowerCase().trim();
      return lower === 'true' || lower === '1';
    }
    return Boolean(value);
  }
  return value;
}

// The two files users import into FUXA, found by the end of their names.
const exportFile = (ending) => path.join(ROOT, fs.readdirSync(ROOT).find((name) => name.endsWith(ending)));
const DEVICE_FILE = exportFile('-device.json');
const SCRIPTS_FILE = exportFile('-scripts.json');

/** Compile the scripts the way FUXA's msm.js does: one module, from <server>/runtime/scripts/msm-scripts.js. */
function compileScripts(scripts, serverDir) {
  let functions = '';
  let exported = '';
  for (const script of scripts) {
    const params = script.parameters.map((p) => p.name).join(',');
    functions += `${script.sync ? '' : 'async'} function ${script.name} (${params}) { try { ${script.code} \n} catch (fuxaError) { console.log(fuxaError); return JSON.stringify(fuxaError); } }`;
    exported += `${script.name}: ${script.name}, `;
  }
  const source = `const path = require('path');  ${functions} module.exports = { ${exported} };`;
  const compiled = new module.constructor();
  compiled._compile(source, path.join(serverDir, 'runtime', 'scripts', 'msm-scripts.js'));
  return compiled.exports;
}

/**
 * A stand-in for FUXA's server, with the device file's tags and the scripts file's scripts.
 * `inits` replaces tags' init values by tag name, as a user does in the device file before importing.
 * `packageDir` is the @ionelectricity/lan that FUXA's server has (null for none): by default, the
 * one installed in this repository.
 */
function startFuxa(inits = {}, { packageDir = ION_LAN_PACKAGE } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-'));
  fs.mkdirSync(path.join(dir, 'runtime', 'scripts'), { recursive: true });
  // The package, installed in the server folder as the README says: here, a link to it.
  const link = path.join(dir, 'node_modules', '@ionelectricity', 'lan');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (packageDir) fs.symlinkSync(packageDir, link, 'dir');

  // FUXA's server runs only devices of its server type, which hold their tags' values. A tag
  // starts at its init value, converted to its type, or at false, 0 or ''. For a device of any
  // other type, such as internal, $getTag finds no value and $setTag stores nothing.
  const devices = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
  const tags = new Map(devices.flatMap((device) => Object.values(device.tags).map((tag) => [tag.id, { device, tag }])));
  const values = new Map();
  for (const [id, { device, tag }] of tags) {
    if (device.type !== 'FuxaServer') continue;
    const init = tag.name in inits ? inits[tag.name] : tag.init;
    const fallback = { boolean: false, number: 0, string: '' }[tag.type];
    values.set(id, init !== undefined && init !== null && init !== '' ? parseValue(init, tag.type) : fallback ?? null);
  }
  // Names the scripts asked for that the device file lacks: FUXA answers null, and the scripts
  // then skip the tag without a word, so the tests catch them here.
  const unknownTags = new Set();
  global.$getTagId = (name, deviceName) => {
    for (const [id, { device, tag }] of tags) if (tag.name === name && (!deviceName || device.name === deviceName)) return id;
    unknownTags.add(`${deviceName}: ${name}`);
    return null;
  };
  global.$getTag = async (id) => (values.has(id) ? values.get(id) : null);
  global.$setTag = async (id, value) => {
    if (!values.has(id)) return null;
    values.set(id, parseValue(value, tags.get(id).tag.type));
    return true;
  };

  const globalsBefore = new Set(Object.keys(global));
  const list = JSON.parse(fs.readFileSync(SCRIPTS_FILE, 'utf8'));
  const scripts = compileScripts(list, dir);
  const deviceName = devices[0].name;
  const find = (compiled, ending) => compiled[Object.keys(compiled).find((name) => name.endsWith(ending))];
  return {
    unknownTags,
    /** Run the script whose name ends with `ending`, with these parameters. */
    run: (ending, ...params) => find(scripts, ending)(...params),
    /** Run that script as other scripts would: compiled from its code after `edit`, as FUXA does after add-scripts.js. */
    runEdited: (edit, ending, ...params) => find(compileScripts(list.map((s) => ({ ...s, code: edit(s.code) })), dir), ending)(...params),
    /** A tag's value, by tag name: null when FUXA holds none. */
    tag: (name) => global.$getTag(global.$getTagId(name, deviceName)),
    /** Several tags' values, by the end of their names: tags('group1.', ['Mode', 'Locked']). */
    tags: async (prefix, names) => Object.fromEntries(
      await Promise.all(names.map(async (name) => [name, await global.$getTag(global.$getTagId(prefix + name, deviceName))])),
    ),
    stop: async () => {
      // FUXA keeps what its scripts store in globals until it restarts, and each test starts a
      // fresh FUXA. So stop what the scripts left running (an entry's stop()), close the relay
      // connections they kept, and forget their globals.
      const kept = Object.keys(global).filter((key) => !globalsBefore.has(key));
      const entries = kept.flatMap((key) => (global[key] instanceof Map ? [...global[key].values()] : []));
      for (const entry of entries) await entry?.stop?.();
      for (const relay of new Set(entries.map((entry) => entry?.relay).filter(Boolean))) relay.close();
      for (const key of kept) Reflect.deleteProperty(global, key);
      // Remove the link first, so that removing the folder can't reach the package it points to.
      if (packageDir) fs.unlinkSync(link);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Run `body({ relay, fuxa })` with a simulated relay (the simulator's `args`) and a stand-in FUXA
 * whose Config_IP points at it (more init values in `inits`, and another package in `packageDir`).
 * Then check that the scripts named only tags the device file has, and sent only the requests the
 * drivers may send.
 */
async function withRelay({ args = [], inits = {}, tls, packageDir }, body) {
  const relay = await startRelay(args);
  let fuxa;
  let requests;
  try {
    fuxa = startFuxa({ Config_IP: `127.0.0.1:${relay.port}`, ...inits }, { packageDir });
    await body({ relay, fuxa });
    requests = Object.keys((await relayState(relay.port, tls)).requests);
  } finally {
    await fuxa?.stop();
    await relay.stop();
  }
  assert.deepEqual([...fuxa.unknownTags], [], 'the scripts named tags that the device file lacks');
  assert.deepEqual(requests.filter((key) => !ALLOWED_REQUESTS.has(key)), [], 'requests the drivers may not send');
}

/** The commands the simulated relay received: PATCH requests to /api/relays and its modes. */
const commands = async (port) => (await relayState(port)).commands;

/** fn(id) for each id, as an object keyed by id: { channel1: ..., channel2: ... }. */
const byId = async (ids, fn) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await fn(id)])));

const GROUP_TAGS = ['Exists', 'Name', 'Channels', 'Relay', 'Pending', 'Mode', 'ModeCause', 'ModePending', 'Locked', 'Switchable'];

test('the telemetry script loads its package the way FUXA lets it', { skip }, async () => {
  await withRelay({}, async ({ fuxa }) => {
    // In a FUXA script a plain require() searches only Node's global folders, never the server's
    // node_modules (see compileScripts), so a script that loads a package that way fails.
    const result = await fuxa.run('_Telemetry');
    assert.doesNotMatch(String(result), /MODULE_NOT_FOUND|Cannot find module|Can't load|need @ionelectricity/);
    assert.equal(result, 'Telemetry updated');
  });
});

test('the telemetry script publishes the channels, the relay groups and the device state, by id', { skip }, async () => {
  await withRelay({}, async ({ fuxa }) => {
    const result = await fuxa.run('_Telemetry');
    assert.equal(typeof (await fuxa.tag('channel1.Voltage')), 'number', `no reading: the script returned ${result}`);
    for (const id of CHANNELS) {
      const voltage = await fuxa.tag(`${id}.Voltage`);
      assert.ok(Math.abs(voltage - 230) < 5, `${id} reads ${voltage} V`);
      const frequency = await fuxa.tag(`${id}.Frequency`);
      assert.ok(Math.abs(frequency - 50) < 0.1, `${id} reads ${frequency} Hz`);
      for (const name of ['Current', 'ActivePower', 'ApparentPower', 'PowerFactor', 'EnergyImport', 'EnergyExport', 'THD_V', 'THD_I']) {
        assert.equal(typeof (await fuxa.tag(`${id}.${name}`)), 'number', `${id}.${name}`);
      }
    }
    // As the relay leaves the factory, each channel is a group of its own: channel1 in group1, and so on.
    assert.deepEqual(await byId(CHANNELS, (id) => fuxa.tag(`${id}.Group`)), {
      channel1: 'group1', channel2: 'group2', channel3: 'group3', channel4: 'group4',
    });
    // The simulated relay starts with channel1 and channel2 on, and every group on its schedule.
    assert.deepEqual(await byId(CHANNELS, (id) => fuxa.tag(`${id}.Relay`)), {
      channel1: true, channel2: true, channel3: false, channel4: false,
    });
    assert.deepEqual(await fuxa.tags('group1.', GROUP_TAGS), {
      Exists: true, Name: 'group1: channel1', Channels: 'channel1', Relay: true, Pending: '', Mode: 'schedule',
      ModeCause: '', ModePending: '', Locked: false, Switchable: false,
    });
    assert.equal(await fuxa.tag('group4.Name'), 'group4: channel4');
    assert.equal(await fuxa.tag('group4.Relay'), false);
    assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Stale', 'Status']), { Online: true, Stale: false, Status: 'OK' });
    assert.ok((await fuxa.tag('channel2.ActivePower')) < 0, 'channel2 exports');
  });
});

test('the group tags follow the relay groups, also when an installer regroups', { skip }, async () => {
  // The simulator's --groups gives each channel's group as the device's own API numbers them:
  // channel1 to channel3 in group1, channel4 in group2.
  await withRelay({ args: ['--groups', '1,1,1,2'] }, async ({ relay, fuxa }) => {
    assert.equal(await fuxa.run('_Telemetry'), 'Telemetry updated');
    assert.deepEqual(await byId(CHANNELS, (id) => fuxa.tag(`${id}.Group`)), {
      channel1: 'group1', channel2: 'group1', channel3: 'group1', channel4: 'group2',
    });
    assert.deepEqual(await fuxa.tags('group1.', ['Exists', 'Name', 'Channels', 'Relay']), {
      Exists: true, Name: 'group1: channel1, channel2, channel3', Channels: 'channel1, channel2, channel3', Relay: true,
    });
    assert.deepEqual(await fuxa.tags('group2.', ['Exists', 'Name', 'Channels']), { Exists: true, Name: 'group2: channel4', Channels: 'channel4' });
    // A group without channels doesn't exist: its tags are empty, so a view can hide it.
    for (const id of ['group3', 'group4']) {
      assert.deepEqual(await fuxa.tags(`${id}.`, GROUP_TAGS), {
        Exists: false, Name: '', Channels: '', Relay: false, Pending: '', Mode: '', ModeCause: '', ModePending: '',
        Locked: false, Switchable: false,
      }, id);
    }

    // An installer regroups the channels while FUXA runs: the next reading shows it, and FUXA's
    // log gets one line.
    const lines = [];
    const log = console.log;
    console.log = (...items) => { lines.push(items.join(' ')); };
    try {
      await control(relay.port, { groups: [1, 2, 3, 3] }); // the simulator's own format: each channel's group number
      assert.equal(await fuxa.run('_Telemetry'), 'Telemetry updated');
      assert.equal(await fuxa.run('_Telemetry'), 'Telemetry updated');
    } finally {
      console.log = log;
    }
    assert.deepEqual(await byId(GROUPS, (id) => fuxa.tag(`${id}.Name`)), {
      group1: 'group1: channel1', group2: 'group2: channel2', group3: 'group3: channel3, channel4', group4: '',
    });
    assert.equal(await fuxa.tag('group3.Exists'), true);
    assert.equal(await fuxa.tag('channel4.Group'), 'group3');
    assert.deepEqual(lines, [
      'iON Circuits: the relay groups changed. Now group1: channel1; group2: channel2; group3: channel3, channel4.',
    ]);
  });
});

test('the control script switches a group only in manual override', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // group1 starts on its schedule, which ignores switch commands: nothing goes to the relay.
    assert.equal(
      await fuxa.run('_Control', 'group1', 'off'),
      "group1 (schedule) doesn't take on or off in this mode: set it to manual_override first. Nothing was sent.",
    );
    assert.deepEqual(await commands(relay.port), []);
    assert.equal((await relayState(relay.port)).on[0], true); // the simulator lists the channels' relays in order

    assert.equal(await fuxa.run('_Control', 'group1', 'manual_override'), 'group1 is now in manual override.');
    assert.equal((await relayState(relay.port)).modes.group_1, 'manual_override');
    assert.deepEqual(await fuxa.tags('group1.', ['Mode', 'Switchable', 'ModePending']), { Mode: 'manual_override', Switchable: true, ModePending: '' });

    // The package waits the 3 seconds the relay needs after a mode change, and finishes once the
    // relay reports the new state. The parameters come from a view as text: spaces around them,
    // quotes and the command's case don't matter, and true and false work as on and off.
    assert.equal(await fuxa.run('_Control', ' group1 ', 'OFF'), 'group1 is now off.');
    assert.equal((await relayState(relay.port)).on[0], false);
    assert.deepEqual(await fuxa.tags('group1.', ['Relay', 'Pending']), { Relay: false, Pending: '' });
    assert.equal(await fuxa.tag('channel1.Relay'), false);
    assert.equal(await fuxa.run('_Control', 'group1', true), 'group1 is now on.');
    assert.equal((await relayState(relay.port)).on[0], true);
    assert.equal(await fuxa.tag('group1.Relay'), true);

    assert.equal(await fuxa.run('_Control', '"group1"', '"schedule"'), 'group1 now follows its schedule.');
    assert.equal((await relayState(relay.port)).modes.group_1, 'schedule');
    assert.deepEqual(await fuxa.tags('group1.', ['Mode', 'Switchable']), { Mode: 'schedule', Switchable: false });
    // Only group1 got commands: one mode change, two switches, one mode change. The device's own
    // API names it group_1; the package translates.
    const sent = await commands(relay.port);
    assert.deepEqual(sent.map((c) => [c.method, c.path, c.body]), [
      ['PATCH', '/api/relays/modes', { group_1: 'manual_override' }],
      ['PATCH', '/api/relays', { desired: { group_1: false } }],
      ['PATCH', '/api/relays', { desired: { group_1: true } }],
      ['PATCH', '/api/relays/modes', { group_1: 'schedule' }],
    ]);
  });
});

test('the control script takes all for every group', { skip }, async () => {
  await withRelay({ args: ['--groups', '1,1,2,2'] }, async ({ relay, fuxa }) => {
    assert.equal(await fuxa.run('_Control', 'all', 'on'), "group1 (schedule) and group2 (schedule) don't take on or off in these modes: set them to manual_override first. Nothing was sent.");
    assert.equal(await fuxa.run('_Control', 'ALL', 'manual_override'), 'Every group is now in manual override.');
    assert.equal(await fuxa.run('_Control', 'all', 'off'), 'Every group is now off.');
    assert.deepEqual((await relayState(relay.port)).on, [false, false, false, false]);
    assert.deepEqual(await byId(['group1', 'group2'], (id) => fuxa.tag(`${id}.Relay`)), { group1: false, group2: false });
    assert.equal(await fuxa.run('_Control', 'all', 'on'), 'Every group is now on.');
    assert.deepEqual((await relayState(relay.port)).on, [true, true, true, true]);
    const sent = await commands(relay.port);
    assert.deepEqual(sent.map((c) => c.body), [
      { group_1: 'manual_override', group_2: 'manual_override' },
      { desired: { group_1: false, group_2: false } },
      { desired: { group_1: true, group_2: true } },
    ]);
  });
});

test('the control script sets demand management, and refuses to switch a managed group', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    assert.equal(await fuxa.run('_Control', 'group2', 'managed'), 'group2 is now under demand management.');
    assert.equal((await relayState(relay.port)).modes.group_2, 'managed');
    assert.deepEqual(await fuxa.tags('group2.', ['Mode', 'ModePending', 'Switchable']), { Mode: 'managed', ModePending: '', Switchable: false });
    // Demand management acts for a reason, which the relay reports as the mode's cause.
    await control(relay.port, { chip_mode: { 2: 'managed_demandcontrol' } });
    await fuxa.run('_Telemetry');
    assert.deepEqual(await fuxa.tags('group2.', ['Mode', 'ModeCause']), { Mode: 'managed', ModeCause: 'demandcontrol' });
    const before = (await commands(relay.port)).length;
    assert.equal(
      await fuxa.run('_Control', 'group2', 'on'),
      "group2 (managed, demandcontrol) doesn't take on or off in this mode: set it to manual_override first. Nothing was sent.",
    );
    assert.equal((await commands(relay.port)).length, before);
    assert.equal(await fuxa.run('_Control', 'group2', 'manual-override'), 'group2 is now in manual override.');
    assert.equal((await relayState(relay.port)).modes.group_2, 'manual_override');
  });
});

test('a locked group shows its lock, and only release releases it', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // A protection trips on group2 and opens its relays; someone switches group3 on the panel.
    await control(relay.port, { fault: { 2: 'overvoltage' }, local_control: { 3: true } });
    await fuxa.run('_Telemetry');
    assert.deepEqual(await fuxa.tags('group2.', ['Mode', 'ModeCause', 'Locked', 'Switchable', 'Relay']), {
      Mode: 'fault', ModeCause: 'overvoltage', Locked: true, Switchable: false, Relay: false,
    });
    assert.deepEqual(await fuxa.tags('group3.', ['Mode', 'ModeCause', 'Locked', 'Relay']), {
      Mode: 'local_control', ModeCause: '', Locked: true, Relay: true,
    });

    // Neither switching nor a mode clears the lock: nothing goes to the relay.
    const locked = 'group2 (fault, overvoltage) is locked. Find out why, then release it with the command release. Nothing was sent.';
    assert.equal(await fuxa.run('_Control', 'group2', 'on'), locked);
    assert.equal(await fuxa.run('_Control', 'group2', 'manual_override'), locked);
    assert.equal(
      await fuxa.run('_Control', 'all', 'schedule'),
      'group2 (fault, overvoltage) and group3 (local_control) are locked. Find out why, then release them with the command release. Nothing was sent.',
    );
    assert.equal(await fuxa.run('_Control', 'group1', 'release'), "group1 isn't locked. Nothing was sent.");
    assert.deepEqual(await commands(relay.port), []);

    assert.equal(
      await fuxa.run('_Control', 'group2', 'release'),
      'Released group2 (fault, overvoltage): it is now in manual override, with its relays as they were.',
    );
    assert.equal((await relayState(relay.port)).modes.group_2, 'manual_override');
    assert.deepEqual(await fuxa.tags('group2.', ['Mode', 'ModeCause', 'Locked', 'Switchable', 'Relay']), {
      Mode: 'manual_override', ModeCause: '', Locked: false, Switchable: true, Relay: false,
    });
    // all releases only the groups that are locked.
    assert.equal(
      await fuxa.run('_Control', 'all', 'release'),
      'Released group3 (local_control): it is now in manual override, with its relays as they were.',
    );
    assert.equal(await fuxa.run('_Control', 'all', 'release'), 'No group is locked. Nothing was sent.');
    assert.deepEqual((await commands(relay.port)).map((c) => c.body), [{ group_2: 'manual_override' }, { group_3: 'manual_override' }]);
    assert.equal(await fuxa.run('_Control', 'group2', 'on'), 'group2 is now on.');
    assert.equal((await relayState(relay.port)).on[1], true);
  });
});

test('the control script refuses a group whose mode another app is changing', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // Another app asks for demand management, and the relay's measuring chip doesn't get there yet.
    await control(relay.port, { stuck: [1] });
    assert.equal((await request(relay.port, 'PATCH', '/api/relays/modes', { group_1: 'managed' })).status, 202);
    const changing = 'group1 (schedule to managed) is still changing mode. Try again in a few seconds. Nothing was sent.';
    assert.equal(await fuxa.run('_Control', 'group1', 'on'), changing);
    // The relay would refuse another mode until the change is done (409).
    assert.equal(await fuxa.run('_Control', 'group1', 'schedule'), changing);
    await fuxa.run('_Telemetry');
    assert.deepEqual(await fuxa.tags('group1.', ['Mode', 'ModePending']), { Mode: 'schedule', ModePending: 'managed' });
    assert.equal((await commands(relay.port)).length, 1); // only the other app's
  });
});

test('the control script refuses a switch while an earlier command still moves the relays the other way', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    assert.equal(await fuxa.run('_Control', 'group1', 'manual_override'), 'group1 is now in manual override.');
    // Another app switches group1 off, and the measuring chip doesn't get there yet.
    await control(relay.port, { stuck: [1] });
    assert.equal((await request(relay.port, 'PATCH', '/api/relays', { desired: { group_1: false } })).status, 202);
    assert.equal(
      await fuxa.run('_Control', 'group1', 'on'),
      'group1 (manual_override) is still carrying out an earlier command to switch off. Try again in a few seconds. Nothing was sent.',
    );
    await fuxa.run('_Telemetry');
    assert.deepEqual(await fuxa.tags('group1.', ['Relay', 'Pending']), { Relay: true, Pending: 'off' });
    assert.equal((await commands(relay.port)).length, 2); // the mode change, and the other app's switch
  });
});

test('control runs that come together run one after the other, and Device.LastCommand shows the last', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // A button with two events, manual_override and then off: FUXA starts both runs at once.
    const results = await Promise.all([fuxa.run('_Control', 'group1', 'manual_override'), fuxa.run('_Control', 'group1', 'off')]);
    assert.deepEqual(results, ['group1 is now in manual override.', 'group1 is now off.']);
    assert.equal((await relayState(relay.port)).on[0], false);
    assert.match(await fuxa.tag('Device.LastCommand'), /^\d\d:\d\d:\d\d group1 is now off\.$/);
    assert.equal(await fuxa.run('_Control', 'group9', 'off'), 'The parameter group must be group1 to group4, or all; it was "group9". Nothing was sent.');
    assert.match(await fuxa.tag('Device.LastCommand'), /^\d\d:\d\d:\d\d The parameter group must be group1 to group4/);
  });
});

test('a script that cannot load the package, or finds 0.2, says why in Device.Status', { skip }, async () => {
  const fuxa = startFuxa({ Config_IP: '127.0.0.1:1' }, { packageDir: null });
  try {
    const result = await fuxa.run('_Telemetry');
    assert.match(result, /^Can't load @ionelectricity\/lan\. Install it in FUXA's server folder: Cannot find module/);
    assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Status']), { Online: false, Status: result });
    assert.equal(await fuxa.run('_Control', 'group1', 'on'), result);
  } finally {
    await fuxa.stop();
  }
  // @ionelectricity/lan 0.2, which numbered the groups, still loaded because FUXA wasn't restarted
  // after an update: what 0.3 exports, without the Channel and Group ids.
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'ion-lan-0.2-'));
  fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ name: '@ionelectricity/lan', version: '0.2.0', main: 'index.js' }));
  fs.writeFileSync(path.join(old, 'index.js'),
    `const { Channel, Group, ...older } = require(${JSON.stringify(ION_LAN_PACKAGE)});\nmodule.exports = { ...older, version: '0.2.0' };\n`);
  const stale = startFuxa({ Config_IP: '127.0.0.1:1' }, { packageDir: old });
  try {
    const result = await stale.run('_Events_FFT');
    assert.equal(result, "These scripts need @ionelectricity/lan 0.3.0 or newer, which names channels and groups by id, and FUXA's server has 0.2.0. Install the newer one, then restart FUXA.");
    assert.deepEqual(await stale.tags('Device.', ['Online', 'Status']), { Online: false, Status: result });
    assert.equal(await stale.run('_Telemetry'), result);
    assert.equal(await stale.run('_Control', 'group1', 'on'), result);
  } finally {
    await stale.stop();
    fs.rmSync(old, { recursive: true, force: true });
  }
});

test('the control script reports a switch the relay does not carry out in time', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    assert.equal(await fuxa.run('_Control', 'group1', 'manual_override'), 'group1 is now in manual override.');
    await control(relay.port, { stuck: [1] }); // the measuring chip ignores the commands for group1
    assert.equal(
      await fuxa.run('_Control', 'group1', 'off'),
      "The relay didn't report the switch of group1 in time. It keeps the command, and may still carry it out.",
    );
  });
});

test('the control script sends nothing when a parameter is wrong, and names the group id to write', { skip }, async () => {
  await withRelay({ args: ['--groups', '1,1,1,2'] }, async ({ relay, fuxa }) => {
    // FUXA passes a parameter that has no value as the parameter itself.
    const unset = { name: 'group', type: 'value', value: null };
    const must = (it) => `The parameter group must be group1 to group4, or all; it was ${it}.`;
    const badCommand = (it) => `The parameter command must be on, off, schedule, manual_override, managed or release; it was ${it}. Nothing was sent.`;
    const cases = [
      // Groups are named, never numbered: a number, as a view's text or not, gets the id to write.
      [[2, 'on'], `${must('2')} Groups are named, not numbered: write "group2", not 2. Nothing was sent.`],
      [['2', 'on'], `${must('"2"')} Groups are named, not numbered: write "group2", not "2". Nothing was sent.`],
      [[' "1" ', 'off'], `${must('"1"')} Groups are named, not numbered: write "group1", not "1". Nothing was sent.`],
      [['4', 'release'], `${must('"4"')} Groups are named, not numbered: write "group4", not "4". Nothing was sent.`],
      // Near misses get a hint, and are still refused: the device's own key, another case, a space or a dash.
      [['group_2', 'on'], `${must('"group_2"')} Did you mean "group2"? Nothing was sent.`],
      [['Group2', 'on'], `${must('"Group2"')} Did you mean "group2"? Nothing was sent.`],
      [['GROUP1', 'schedule'], `${must('"GROUP1"')} Did you mean "group1"? Nothing was sent.`],
      [['group 3', 'on'], `${must('"group 3"')} Did you mean "group3"? Nothing was sent.`],
      [['group-4', 'off'], `${must('"group-4"')} Did you mean "group4"? Nothing was sent.`],
      // Anything else that isn't a group id, or all.
      [[5, 'on'], `${must('5')} Nothing was sent.`],
      [['0', 'on'], `${must('"0"')} Nothing was sent.`],
      [['group5', 'on'], `${must('"group5"')} Nothing was sent.`],
      [['group0', 'on'], `${must('"group0"')} Nothing was sent.`],
      [['channel2', 'on'], `${must('"channel2"')} Nothing was sent.`],
      [['group1,group2', 'on'], `${must('"group1,group2"')} Nothing was sent.`],
      [['1, 2', 'on'], `${must('"1, 2"')} Nothing was sent.`],
      [['every', 'on'], `${must('"every"')} Nothing was sent.`],
      [['', 'on'], `${must('empty')} Nothing was sent.`],
      [[unset, 'on'], `${must('empty')} Nothing was sent.`],
      // The names of an object's own properties are no group either.
      [['constructor', 'on'], `${must('"constructor"')} Nothing was sent.`],
      [['__proto__', 'on'], `${must('"__proto__"')} Nothing was sent.`],
      [['toString', 'off'], `${must('"toString"')} Nothing was sent.`],
      [['hasOwnProperty', 'release'], `${must('"hasOwnProperty"')} Nothing was sent.`],
      [['group1', 'toggle'], badCommand('"toggle"')],
      [['group1', 'constructor'], badCommand('"constructor"')],
      [['group1', '__proto__'], badCommand('"__proto__"')],
      [['group1', undefined], badCommand('empty')],
      // An id of a group that has no channels on this relay.
      [['group3', 'on'], "group3 has no channels, so it doesn't exist. The relay's groups: group1, group2. Nothing was sent."],
      [['group4', 'release'], "group4 has no channels, so it doesn't exist. The relay's groups: group1, group2. Nothing was sent."],
    ];
    for (const [params, expected] of cases) {
      assert.equal(await fuxa.run('_Control', ...params), expected, JSON.stringify(params));
    }
    assert.deepEqual(await commands(relay.port), []);
  });
});

/**
 * @ionelectricity/lan as installed, except that `global.ionFuxaRace`, when a test sets it, runs once
 * on the relay right after the next readGroups(): the control script's own check. So the relay
 * changes between that check and the command, as when another app or the relay itself changes a
 * group at that moment, and the package's own checks refuse the command.
 */
function racyPackage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ion-lan-racy-'));
  const { version } = JSON.parse(fs.readFileSync(path.join(ION_LAN_PACKAGE, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@ionelectricity/lan', version, main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), `const lan = require(${JSON.stringify(ION_LAN_PACKAGE)});
class SmartRelay extends lan.SmartRelay {
  async readGroups() {
    const groups = await super.readGroups();
    const race = global.ionFuxaRace;
    global.ionFuxaRace = undefined;
    if (race) await race();
    return groups;
  }
}
module.exports = { ...lan, SmartRelay };
`);
  return dir;
}

test("the package's advice in a refusal names the control script's command", { skip }, async () => {
  const packageDir = racyPackage();
  try {
    await withRelay({ packageDir }, async ({ relay, fuxa }) => {
      assert.equal(await fuxa.run('_Control', 'all', 'manual_override'), 'Every group is now in manual override.');
      const sent = (await commands(relay.port)).length;
      // A protection trips on group2 right after the script checked it.
      global.ionFuxaRace = () => control(relay.port, { fault: { 2: 'overvoltage' } });
      assert.equal(
        await fuxa.run('_Control', 'group2', 'on'),
        'Control Error: group2 is locked because a protection tripped (fault_overvoltage). A locked group takes no command ' +
          'until it is released with the command release, which puts it in manual override.',
      );
      // Demand management takes group1 over right after the script checked it.
      global.ionFuxaRace = () => control(relay.port, { chip_mode: { 1: 'managed' } });
      assert.equal(
        await fuxa.run('_Control', 'group1', 'off'),
        'Control Error: The relay would ignore a switch command for group1 (managed): it switches only groups in manual ' +
          'override. Put it in manual override first: run the command manual_override.',
      );
      assert.equal((await commands(relay.port)).length, sent, 'the package sent nothing');
      // Another app starts a mode change for group3 right after the script checked it.
      global.ionFuxaRace = async () => {
        await control(relay.port, { stuck: [3] });
        assert.equal((await request(relay.port, 'PATCH', '/api/relays/modes', { group_3: 'managed' })).status, 202);
      };
      assert.equal(
        await fuxa.run('_Control', 'group3', 'on'),
        "Control Error: A mode change is still under way for group3 (to managed), so the relay can't take a switch " +
          'command for it yet. Try again in a few seconds.',
      );
      assert.equal((await commands(relay.port)).length, sent + 1, "only the other app's mode change");
    });
  } finally {
    fs.rmSync(packageDir, { recursive: true, force: true });
  }
});

test('the telemetry script reports a relay it cannot reach, and one that is still starting', { skip }, async () => {
  await withRelay({ args: ['--not-ready', '60'] }, async ({ fuxa }) => {
    // The relay answers 503 until it has read its relays after starting; the package asks a few
    // times before it gives up.
    const result = await fuxa.run('_Telemetry');
    assert.match(result, /^Error: /);
    assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Status']), { Online: false, Status: result });
    assert.equal(await fuxa.run('_Control', 'group1', 'on'), 'The relay is still starting. Try again in a few seconds.');
  });
  await withRelay({ inits: { Config_IP: '127.0.0.1:1' } }, async ({ fuxa }) => {
    const result = await fuxa.run('_Telemetry');
    assert.match(result, /^Error: .*127\.0\.0\.1/);
    assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Status']), { Online: false, Status: result });
  });
  await withRelay({ inits: { Config_IP: '' } }, async ({ fuxa }) => {
    assert.equal(await fuxa.run('_Telemetry'), 'IP not set');
    assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Status']), { Online: false, Status: 'IP not set' });
    assert.equal(await fuxa.run('_Control', 'group1', 'on'), 'IP not set. Nothing was sent.');
  });
});

/** Throwaway certificates from ion-lan-simulator's simulator/make_certs.py in a new folder, or null when it can't make them. */
function makeCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-certs-'));
  const made = spawnSync(process.env.PYTHON || 'python3', [path.join(path.dirname(SIMULATOR), 'make_certs.py'), dir], { encoding: 'utf8' });
  if (made.status === 0) return dir;
  fs.rmSync(dir, { recursive: true, force: true });
  return null;
}

test('the scripts reach a relay over HTTPS, with its passcode and a client certificate', { skip }, async (t) => {
  const certs = makeCerts();
  if (!certs) {
    t.skip("make_certs.py needs the openssl command or Python's cryptography package (set PYTHON)");
    return;
  }
  const file = (name) => path.join(certs, name);
  const tls = { ca: file('ca.pem'), cert: file('client.pem'), key: file('client.key') };
  // A relay on HTTPS only, which asks for its passcode and for a client certificate (mTLS).
  const args = ['--passcode', '01234567', '--cert', file('server.pem'), '--key', file('server.key'), '--client-ca', file('ca.pem')];
  const inits = {
    Config_Passcode: '01234567', Config_HTTPS: 'true', Config_CA_File: tls.ca, Config_Client_Cert_File: tls.cert, Config_Client_Key_File: tls.key,
  };
  try {
    await withRelay({ args, inits, tls }, async ({ fuxa }) => {
      assert.equal(await fuxa.run('_Telemetry'), 'Telemetry updated');
      assert.equal(await fuxa.tag('Device.Online'), true);
      assert.equal(await fuxa.run('_Control', 'group1', 'manual_override'), 'group1 is now in manual override.');
      assert.match(await fuxa.run('_Events_FFT'), /^Events: monitor started, with the events from now on\. Harmonics: updated\.$/);
    });
    await withRelay({ args, inits: { ...inits, Config_Passcode: '76543210' }, tls }, async ({ fuxa }) => {
      const result = await fuxa.run('_Telemetry');
      assert.match(result, /^Error: .*passcode/i);
      assert.deepEqual(await fuxa.tags('Device.', ['Online', 'Status']), { Online: false, Status: result });
    });
    await withRelay({ args, inits: { ...inits, Config_Client_Cert_File: '', Config_Client_Key_File: '' }, tls }, async ({ fuxa }) => {
      assert.match(await fuxa.run('_Telemetry'), /^Error: .*certificate/i);
    });
  } finally {
    fs.rmSync(certs, { recursive: true, force: true });
  }
});

test('the events script replaces a monitor that other scripts started', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // Scripts of another build started the monitor, as before add-scripts.js installed these:
    // FUXA keeps it running when it reloads its scripts.
    const older = (code) => code.replace(/^const BUILD = '[^']*';$/m, "const BUILD = '2.0.0+older';");
    assert.match(await fuxa.runEdited(older, '_Events_FFT'), /^Events: monitor started, with the events from now on\./);
    assert.match(await fuxa.runEdited(older, '_Events_FFT'), /^Events: copied as they happen\./);
    assert.match(
      await fuxa.run('_Events_FFT'),
      /^Events: monitor started in place of one that other scripts started, with the events from now on\./,
    );
    assert.match(await fuxa.run('_Events_FFT'), /^Events: copied as they happen\./);
    await sleep(1500); // the new monitor's first check sets where "now" is
    await control(relay.port, { pq_event: { channel: 2, type: 'SWELL', duration: 40, value: 253.1, dvss: 2 } });
    await waitFor(async () => (await fuxa.tag('channel2.PQI_Value')) === 253.1, 'the swell, copied by the new monitor');
  });
});

test('the events script copies the relay events into the tags, with channel ids', { skip }, async () => {
  // The simulated relay logs two system events as it starts, a power-up and a clock
  // synchronisation, so a copy that stopped after them saved system record 2 as the next.
  const inits = { 'Events.LastSystem_Index': '2', 'Events.LastPQI_Index': '0' };
  await withRelay({ inits }, async ({ relay, fuxa }) => {
    await control(relay.port, {
      pq_event: { channel: 3, type: 'DIP', duration: 70, value: 175.5, dvss: 4 }, // the simulator numbers the channel
      timetable: { 1: false }, // group1 follows its schedule, which now switches it off
    });
    const result = await fuxa.run('_Events_FFT');
    assert.match(String(result), /^Events: monitor started, from the saved position\. Harmonics: updated\.$/);
    // Harmonics: the spectrum of each channel, 51 values from the DC component to harmonic 50.
    for (const id of CHANNELS) {
      const voltage = JSON.parse(await fuxa.tag(`${id}.FFT_V`));
      const current = JSON.parse(await fuxa.tag(`${id}.FFT_I`));
      assert.equal(voltage.length, 51);
      assert.equal(current.length, 51);
      assert.ok(voltage[1] > 0.3 && voltage[1] < 0.4, `${id} fundamental ${voltage[1]}`);
    }
    // PQI_State shows the event's kind for 2 seconds: 2 is a dip.
    await waitFor(async () => (await fuxa.tag('channel3.PQI_State')) === 2, 'the dip on channel3');
    assert.equal(await fuxa.tag('channel3.PQI_Value'), 175.5); // V
    assert.equal(await fuxa.tag('channel3.PQI_Duration'), 70); // ms
    const dip = JSON.parse(await fuxa.tag('Events.LastPQI_Data'));
    assert.deepEqual([dip.type, dip.kind, dip.channel, dip.voltage], ['power_quality_event', 'dip', 'channel3', 175.5]);
    // The index tags hold the next record to read from each log.
    await waitFor(async () => (await fuxa.tag('Events.LastSystem_Index')) === 3, 'the relay change copied');
    assert.equal(await fuxa.tag('Events.LastPQI_Index'), 1);
    // A relay change holds each channel's relay before and after, keyed by channel id.
    const change = JSON.parse(await fuxa.tag('Events.LastSystem_Data'));
    assert.equal(change.type, 'relay_changed');
    assert.deepEqual(change.before, { channel1: true, channel2: true, channel3: false, channel4: false });
    assert.deepEqual(change.after, { channel1: false, channel2: true, channel3: false, channel4: false });
    assert.deepEqual(change.changes, [{ channel: 'channel1', on: false }]);
    assert.match(String(await fuxa.run('_Events_FFT')), /^Events: copied as they happen\./);
    await waitFor(async () => (await fuxa.tag('channel3.PQI_State')) === 0, 'PQI_State back to 0');
  });
});

test('without a saved position the events script copies only new events', { skip }, async () => {
  await withRelay({}, async ({ relay, fuxa }) => {
    // A swell logged before the copy starts stays out of the tags.
    await control(relay.port, { pq_event: { channel: 3, type: 'SWELL', duration: 40, value: 253.1, dvss: 2 } });
    assert.match(String(await fuxa.run('_Events_FFT')), /^Events: monitor started, with the events from now on\./);
    await sleep(1500); // the monitor's first check sets where "now" is
    await control(relay.port, { pq_event: { channel: 4, type: 'INTERRUPT', duration: 1200, value: 0, dvss: 0 } });
    // 1 is an interruption.
    await waitFor(async () => (await fuxa.tag('channel4.PQI_State')) === 1, 'the interruption on channel4');
    assert.equal(await fuxa.tag('channel4.PQI_Duration'), 1200);
    assert.equal(await fuxa.tag('channel3.PQI_State'), 0);
    assert.equal(await fuxa.tag('channel3.PQI_Value'), 0);
    await waitFor(async () => (await fuxa.tag('Events.LastPQI_Index')) === 2, 'the saved position after the interruption');
  });
});
