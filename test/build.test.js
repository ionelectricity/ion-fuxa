'use strict';

// Checks that the two files users import are what build.js makes from src/, so that nobody
// changes one without the other, and that the device file holds what the README describes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { outputs } = require('../build');

const CHANNELS = ['channel1', 'channel2', 'channel3', 'channel4'];
const GROUPS = ['group1', 'group2', 'group3', 'group4'];

test('the device and scripts files are what build.js makes from src/', () => {
  const names = outputs().map(([file]) => path.basename(file));
  assert.deepEqual(names, ['ion-circuits-device.json', 'ion-circuits-scripts.json']);
  for (const [file, text] of outputs()) {
    assert.equal(fs.readFileSync(file, 'utf8'), text, `${path.basename(file)} differs from src/: run npm run build`);
  }
});

test('the device file has the tags of the channels and the groups, named by id, and the settings', () => {
  const [[, deviceText]] = outputs();
  const devices = JSON.parse(deviceText);
  assert.equal(devices.length, 1);
  const [device] = devices;
  assert.deepEqual([device.id, device.name, device.type], ['d_ion_circuits', 'iON Circuits', 'FuxaServer']);
  const tags = Object.values(device.tags);
  for (const [id, tag] of Object.entries(device.tags)) assert.equal(tag.id, id);
  assert.equal(new Set(tags.map((tag) => tag.name)).size, tags.length, 'tag names repeat');
  const names = tags.map((tag) => tag.name);
  const prefixes = [...new Set(names.map((name) => (name.startsWith('Config_') ? 'Config' : name.split('.')[0])))];
  assert.deepEqual(prefixes, ['Config', 'Device', 'Events', ...CHANNELS, ...GROUPS]);
  assert.equal(names.filter((name) => name.startsWith('channel1.')).length, 17);
  assert.equal(names.filter((name) => name.startsWith('group1.')).length, 10);
  assert.equal(device.tags.t_channel1_voltage.name, 'channel1.Voltage');
  assert.equal(device.tags.t_group2_mode.name, 'group2.Mode');
  // Channels and groups are named by id, never numbered (ion-lan#7): no Channel_1 or Group_1 as in
  // version 2, and no number where a group belongs.
  assert.deepEqual(names.filter((name) => /(?:channel|group|line)[\s_-]\d/i.test(name)), []);
  assert.equal(device.tags.t_channel1_group.type, 'string');
  for (const tag of tags) {
    assert.ok(['number', 'boolean', 'string'].includes(tag.type), `${tag.name} has the type ${tag.type}`);
    assert.equal(typeof tag.description, 'string');
    assert.doesNotMatch(tag.description, /\b(?:channels?|groups?) \d|\b1 to 4\b|Group N/i, tag.name);
    assert.deepEqual(tag.daq, { enabled: false, interval: 60 });
  }
});

test('the scripts file has the three scripts, each compiled whole', () => {
  const [, [, scriptsText]] = outputs();
  const scripts = JSON.parse(scriptsText);
  assert.deepEqual(scripts.map((s) => [s.name, s.mode, s.scheduling.mode, s.scheduling.interval]), [
    ['iON_Circuits_Telemetry', 'SERVER', 'interval', 3],
    ['iON_Circuits_Events_FFT', 'SERVER', 'interval', 10],
    ['iON_Circuits_Control', 'SERVER', 'none', 0],
  ]);
  // The ids are those of version 2: FUXA keeps scripts by id, so add-scripts.js replaces the
  // version 2 scripts, and a view's button keeps its script.
  assert.deepEqual(scripts.map((s) => s.id), ['s_ion_relay_telemetry', 's_ion_relay_events_fft', 's_ion_relay_control']);
  assert.deepEqual(scripts[2].parameters, [{ name: 'group', type: 'value', value: null }, { name: 'command', type: 'value', value: null }]);
  // Each script carries the code that loads the package and reaches the relay, the same in all three.
  const shared = fs.readFileSync(path.join(__dirname, '..', 'src', 'scripts', 'shared.js'), 'utf8').trimEnd();
  for (const script of scripts) assert.ok(script.code.includes(shared), `${script.name} lacks the shared code`);
  // Neither the old command routes nor channel keys: the scripts reach the relay only through the package.
  for (const script of scripts) {
    assert.doesNotMatch(script.code, /channel_\d|enableRelay|relayComand|axios|fetch\(|http\.request/i, script.name);
    assert.match(script.code, /^\/\/ iON Circuits for FUXA \d+\.\d+\.\d+\nconst BUILD = '\d+\.\d+\.\d+\+[0-9a-f]{10}';/, script.name);
  }
});
