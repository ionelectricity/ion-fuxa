'use strict';
// An end-to-end check in a real FUXA. It starts the relay simulator of ion-lan-simulator and FUXA's
// server on 127.0.0.1, imports the device file the way FUXA's editor does ("Import Connections"),
// adds the scripts with add-scripts.js, and then checks, through FUXA's API:
//  - that add-scripts.js replaces the scripts of version 2, which have the same ids;
//  - the tags the telemetry script fills in, per channel and per relay group, named by id;
//  - the events and the harmonics the events script copies;
//  - the control script, run the way a view runs it: refused commands that send nothing (a group
//    number among them), manual override, switching, a parameter without a value, back to the
//    schedule;
//  - a protection trip that locks a group, and its release;
//  - an installer regrouping the channels while FUXA runs;
//  - a restart of FUXA, after which the scripts carry on;
//  - that the relay got only the requests the drivers may send.
// It stops FUXA and the simulator at the end, and removes FUXA's folder for the test.
//
// It runs only when FUXA_DIR names the folder of FUXA's server (the one that holds main.js and
// runtime/), with @ionelectricity/lan 0.3 installed where FUXA's scripts find it (see the README),
// and ION_LAN_SIMULATOR names simulator/ion_sim.py of ion-lan-simulator. For example, with FUXA
// 1.3.5 from npm and the package packed in a checkout of ion-lan-js (npm pack in its folder):
//
//   mkdir fuxa-real && cd fuxa-real && npm init -y
//   npm install @frangoteam/fuxa@1.3.5 /path/to/ion-lan-js/ionelectricity-lan-0.3.0.tgz
//   FUXA_DIR=$PWD/node_modules/@frangoteam/fuxa \
//     ION_LAN_SIMULATOR=/path/to/ion-lan-js/ion-lan-simulator/simulator/ion_sim.py \
//     node --test /path/to/this/repository/test/e2e-real-fuxa.test.js

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ALLOWED_REQUESTS, control, relayState, request, sleep, startRelay, waitFor } = require('./support');
const { device, tagId } = require('../src/device');

const ROOT = path.join(__dirname, '..');
const FUXA_DIR = process.env.FUXA_DIR && path.resolve(process.env.FUXA_DIR);
const SIMULATOR = process.env.ION_LAN_SIMULATOR;
const skip = !FUXA_DIR ? 'FUXA_DIR names no FUXA server folder'
  : !SIMULATOR ? 'ION_LAN_SIMULATOR names no simulator script' : false;

const SCRIPTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'ion-circuits-scripts.json'), 'utf8'));
const CONTROL = SCRIPTS.find((script) => script.name.endsWith('_Control'));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Start FUXA's server with this user folder, on 127.0.0.1 only. Resolves once its API answers. */
async function startFuxa(userDir, port, output) {
  const child = spawn(process.execPath, [path.join(FUXA_DIR, 'main.js'), '--port', String(port), '--userDir', userDir], {
    cwd: userDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const keep = (chunk) => {
    output.push(chunk.toString('utf8'));
    if (output.length > 400) output.splice(0, output.length - 400);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
  };
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`FUXA stopped with exit code ${child.exitCode}`);
      try {
        return (await request(port, 'GET', '/api/settings')).status === 200;
      } catch {
        return false;
      }
    }, "FUXA's API", 60000, 250);
  } catch (err) {
    await stop();
    throw err;
  }
  // FUXA gives its scripts $getTag, $setTag and $getTagId on its script manager's first check, a
  // second after it starts. A script saved before then can't use them until FUXA restarts (see
  // the README), so wait as a user would.
  await sleep(3000);
  return { stop };
}

/** The values of these tags, by name, through FUXA's API. */
async function tags(port, names) {
  const ids = names.map(tagId);
  const answer = await request(port, 'GET', `/api/getTagValue?ids=${encodeURIComponent(JSON.stringify(ids))}`);
  assert.equal(answer.status, 200, `getTagValue: ${JSON.stringify(answer.body)}`);
  return Object.fromEntries(names.map((name, i) => [name, answer.body.find((item) => item.id === ids[i])?.value]));
}

const tag = async (port, name) => (await tags(port, [name]))[name];

/** Run the control script the way a view's event runs it: the script with the event's parameter values. */
async function runControl(port, group, command) {
  const parameters = [{ name: 'group', type: 'value', value: group }, { name: 'command', type: 'value', value: command }];
  const script = { ...CONTROL, parameters };
  const answer = await request(port, 'POST', '/api/runscript', { params: { script, toLogEvent: false } });
  assert.equal(answer.status, 200, `runscript: ${JSON.stringify(answer.body)}`);
  return answer.body;
}

const tail = (output) => output.join('').split('\n').slice(-60).join('\n');

function addScripts(port) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'add-scripts.js'), `http://127.0.0.1:${port}`], { timeout: 30000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

test('the files work in a real FUXA', { skip, timeout: 300000 }, async (t) => {
  // The package must be where FUXA's scripts look for it: the node_modules folders from FUXA's
  // runtime/scripts folder upwards.
  const scriptsDir = path.join(FUXA_DIR, 'runtime', 'scripts');
  assert.ok(fs.existsSync(path.join(FUXA_DIR, 'main.js')), `FUXA_DIR has no main.js: ${FUXA_DIR}`);
  const lan = require(require.resolve('@ionelectricity/lan', { paths: [scriptsDir] }));
  assert.ok(lan.Group && lan.Channel, `FUXA finds @ionelectricity/lan ${lan.version}, older than 0.3.0`);
  t.diagnostic(`FUXA ${JSON.parse(fs.readFileSync(path.join(FUXA_DIR, 'package.json'), 'utf8')).version}, @ionelectricity/lan ${lan.version}, Node.js ${process.version}`);

  const relay = await startRelay(SIMULATOR, ['--groups', '1,1,1,2']);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-e2e-'));
  const output = [];
  let fuxa;
  try {
    // FUXA's own settings, with its server on 127.0.0.1 and room for the test's API requests.
    fs.mkdirSync(path.join(userDir, '_appdata'));
    const defaults = path.join(FUXA_DIR, 'settings.default.js');
    fs.writeFileSync(path.join(userDir, '_appdata', 'settings.js'),
      `module.exports = Object.assign({}, require(${JSON.stringify(defaults)}), { uiHost: '127.0.0.1', apiRateLimitMax: 100000 });\n`);
    const port = await freePort();
    fuxa = await startFuxa(userDir, port, output);
    // Each step is a subtest. A failing one reports FUXA's last lines of output with its error.
    const step = (name, fn) => t.test(name, async () => {
      try {
        await fn();
      } catch (err) {
        err.message += `\nFUXA's output, last lines:\n${tail(output)}`;
        throw err;
      }
    });

    // A FUXA that has the scripts of version 2, as add-scripts.js 2.0.0 saved them: the same ids,
    // other names.
    const v2 = [['s_ion_relay_telemetry', 'iON_Smart_Relay_Telemetry'], ['s_ion_relay_events_fft', 'iON_Smart_Relay_Events_FFT'],
      ['s_ion_relay_control', 'iON_Smart_Relay_Control']];
    for (const [id, name] of v2) {
      const script = { id, name, mode: 'SERVER', parameters: [], scheduling: { mode: 'none', interval: 0, schedules: [] }, permission: 255, code: "return 'version 2';" };
      assert.equal((await request(port, 'POST', '/api/projectData', { cmd: 'set-script', data: script })).status, 200);
    }

    // The user sets Config_IP in the device file, then imports it: the editor sends each device
    // of the file to FUXA's project API.
    const [relayDevice] = device();
    relayDevice.tags[tagId('Config_IP')].init = `127.0.0.1:${relay.port}`;
    const imported = await request(port, 'POST', '/api/projectData', { cmd: 'set-device', data: relayDevice });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const added = await addScripts(port);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.stdout.match(/^Saved the script /gm).length, 3, added.stdout);

    await step('add-scripts.js replaces the scripts of version 2', async () => {
      const project = await request(port, 'GET', '/api/project');
      assert.equal(project.status, 200);
      assert.deepEqual(project.body.scripts.map((script) => [script.id, script.name]), SCRIPTS.map((script) => [script.id, script.name]));
    });

    await step('telemetry: channels, relay groups and the device state, by id', async () => {
      await waitFor(async () => (await tag(port, 'Device.Online')) === true, 'the first reading', 30000, 500);
      const device = await tags(port, ['Device.Online', 'Device.Stale', 'Device.Status']);
      assert.deepEqual(device, { 'Device.Online': true, 'Device.Stale': false, 'Device.Status': 'OK' });
      const channels = await tags(port, ['channel1.Voltage', 'channel1.Current', 'channel1.Frequency', 'channel1.Relay', 'channel4.Relay']);
      assert.ok(Math.abs(channels['channel1.Voltage'] - 230) < 5, JSON.stringify(channels));
      assert.ok(channels['channel1.Current'] > 0 && Math.abs(channels['channel1.Frequency'] - 50) < 0.1, JSON.stringify(channels));
      assert.deepEqual([channels['channel1.Relay'], channels['channel4.Relay']], [true, false]);
      const groups = await tags(port, ['channel1.Group', 'channel3.Group', 'channel4.Group', 'group1.Name', 'group1.Channels',
        'group1.Mode', 'group2.Name', 'group3.Exists', 'group3.Name']);
      assert.deepEqual(groups, {
        'channel1.Group': 'group1', 'channel3.Group': 'group1', 'channel4.Group': 'group2',
        'group1.Name': 'group1: channel1, channel2, channel3', 'group1.Channels': 'channel1, channel2, channel3',
        'group1.Mode': 'schedule', 'group2.Name': 'group2: channel4', 'group3.Exists': false, 'group3.Name': '',
      });
    });

    await step('events and harmonics', async () => {
      // The events script's first run reads the harmonics and starts copying the events from then on.
      const spectrum = await waitFor(async () => {
        const text = await tag(port, 'channel1.FFT_V');
        return text ? JSON.parse(text) : null;
      }, 'the harmonics', 30000, 500);
      assert.equal(spectrum.length, 51);
      await sleep(4000); // the monitor's first check sets where "from then on" starts
      await control(relay.port, { pq_event: { channel: 3, type: 'DIP', duration: 70, value: 175.5, dvss: 4 } });
      await waitFor(async () => (await tag(port, 'channel3.PQI_Value')) === 175.5, 'the dip on channel3', 30000, 500);
      assert.equal(await tag(port, 'channel3.PQI_Duration'), 70);
      const dip = JSON.parse(await tag(port, 'Events.LastPQI_Data'));
      assert.deepEqual([dip.type, dip.kind, dip.channel, dip.voltage], ['power_quality_event', 'dip', 'channel3', 175.5]);
      assert.equal(await tag(port, 'Events.LastPQI_Index'), 1);
    });

    await step('control: a group switches only in manual override', async () => {
      assert.equal(
        await runControl(port, 'group1', 'off'),
        "group1 (schedule) doesn't take on or off in this mode: set it to manual_override first. Nothing was sent.",
      );
      // A button made for version 2 names the group by number: refused, with the id to write.
      assert.equal(
        await runControl(port, '1', 'manual_override'),
        'The parameter group must be group1 to group4, or all; it was "1". Groups are named, not numbered: write "group1", not "1". Nothing was sent.',
      );
      assert.deepEqual((await relayState(relay.port)).commands, []);
      assert.equal(await runControl(port, 'group1', 'manual_override'), 'group1 is now in manual override.');
      const started = Date.now();
      assert.equal(await runControl(port, 'group1', 'off'), 'group1 is now off.');
      t.diagnostic(`switching off took ${Date.now() - started} ms, with the 3 s pause after the mode change`);
      assert.deepEqual((await relayState(relay.port)).on, [false, false, false, false]); // the simulator lists the channels in order
      assert.deepEqual(await tags(port, ['group1.Relay', 'group1.Mode', 'channel2.Relay']), {
        'group1.Relay': false, 'group1.Mode': 'manual_override', 'channel2.Relay': false,
      });
      // A view's parameter left without a value: FUXA passes the parameter itself.
      assert.equal(
        await runControl(port, 'group1', null),
        'The parameter command must be on, off, schedule, manual_override, managed or release; it was empty. Nothing was sent.',
      );
      assert.equal(await runControl(port, 'group1', 'schedule'), 'group1 now follows its schedule.');
      assert.equal((await relayState(relay.port)).modes.group_1, 'schedule');
      // A button with two events: FUXA's client sends both runs at once, and they run in turn.
      const both = await Promise.all([runControl(port, 'group2', 'manual_override'), runControl(port, 'group2', 'on')]);
      assert.deepEqual(both, ['group2 is now in manual override.', 'group2 is now on.']);
      assert.equal((await relayState(relay.port)).on[3], true);
      await waitFor(async () => (await tag(port, 'Events.LastSystem_Data')).includes('relay_changed'), 'a relay change copied', 30000, 500);
      const change = JSON.parse(await tag(port, 'Events.LastSystem_Data'));
      assert.deepEqual(Object.keys(change.after), ['channel1', 'channel2', 'channel3', 'channel4']);
    });

    await step("the script editor's Test panel runs the scripts", async () => {
      // What the editor's Test panel posts: the script with its code and the panel's parameter
      // values, and test true. FUXA compiles it apart, with a console that only has log.
      const testRun = async (script, values = []) => {
        const parameters = script.parameters.map((p, i) => ({ name: p.name, type: p.type, value: values[i] ?? null }));
        const posted = { id: script.id, name: script.name, code: script.code, sync: false, parameters, mode: script.mode, test: true, outputId: script.id };
        const answer = await request(port, 'POST', '/api/runscript', { params: { script: posted, toLogEvent: false } });
        assert.equal(answer.status, 200, `runscript: ${JSON.stringify(answer.body)}`);
        return answer.body;
      };
      const byEnding = (ending) => SCRIPTS.find((script) => script.name.endsWith(ending));
      // A run that meets the scheduled one under way stops, and says so.
      const telemetry = new Set();
      await waitFor(async () => {
        const result = await testRun(byEnding('_Telemetry'));
        telemetry.add(result);
        return result === 'Telemetry updated';
      }, 'a test run of the telemetry script', 20000, 200);
      assert.deepEqual([...telemetry].filter((r) => r !== 'Telemetry updated' && r !== 'The last reading is still running'), []);
      assert.match(await testRun(byEnding('_Events_FFT')), /^Events: copied as they happen\. Harmonics: updated\.$/);
      assert.equal(await testRun(CONTROL, ['group4', 'on']), "group4 has no channels, so it doesn't exist. The relay's groups: group1, group2. Nothing was sent.");
      assert.match(await tag(port, 'Device.LastCommand'), /^\d\d:\d\d:\d\d group4 has no channels/);
    });

    await step('a locked group, and its release', async () => {
      await control(relay.port, { fault: { 2: 'overvoltage' } });
      await waitFor(async () => (await tag(port, 'group2.Locked')) === true, 'the lock', 30000, 500);
      assert.deepEqual(await tags(port, ['group2.Mode', 'group2.ModeCause', 'group2.Switchable']), {
        'group2.Mode': 'fault', 'group2.ModeCause': 'overvoltage', 'group2.Switchable': false,
      });
      const sent = (await relayState(relay.port)).commands.length;
      assert.equal(
        await runControl(port, 'group2', 'manual_override'),
        'group2 (fault, overvoltage) is locked. Find out why, then release it with the command release. Nothing was sent.',
      );
      assert.equal((await relayState(relay.port)).commands.length, sent);
      assert.equal(
        await runControl(port, 'group2', 'release'),
        'Released group2 (fault, overvoltage): it is now in manual override, with its relays as they were.',
      );
      assert.deepEqual(await tags(port, ['group2.Locked', 'group2.Mode', 'group2.ModeCause']), {
        'group2.Locked': false, 'group2.Mode': 'manual_override', 'group2.ModeCause': '',
      });
    });

    await step('an installer regroups the channels while FUXA runs', async () => {
      await control(relay.port, { groups: [1, 2, 3, 3] }); // the simulator's own format: each channel's group number
      await waitFor(async () => (await tag(port, 'group3.Name')) === 'group3: channel3, channel4', 'the new groups', 30000, 500);
      assert.deepEqual(await tags(port, ['group1.Name', 'group2.Name', 'group3.Exists', 'channel4.Group']), {
        'group1.Name': 'group1: channel1', 'group2.Name': 'group2: channel2', 'group3.Exists': true, 'channel4.Group': 'group3',
      });
      assert.match(output.join(''), /iON Circuits: the relay groups changed\. Now group1: channel1; group2: channel2; group3: channel3, channel4\./);
    });

    await step('after a restart of FUXA the scripts carry on', async () => {
      await fuxa.stop();
      fuxa = await startFuxa(userDir, port, output);
      await waitFor(async () => (await tag(port, 'Device.Online')) === true, 'a reading after the restart', 30000, 500);
      assert.deepEqual(await tags(port, ['Config_IP', 'group3.Name', 'Events.LastPQI_Index']), {
        'Config_IP': `127.0.0.1:${relay.port}`, 'group3.Name': 'group3: channel3, channel4', 'Events.LastPQI_Index': 0,
      });
      assert.equal(await runControl(port, 'group3', 'manual_override'), 'group3 is now in manual override.');
    });

    await step('the relay got only the requests the drivers may send', async () => {
      const requests = Object.keys((await relayState(relay.port)).requests);
      assert.deepEqual(requests.filter((key) => !ALLOWED_REQUESTS.has(key)), []);
      t.diagnostic(`requests: ${requests.join(', ')}`);
    });
  } catch (err) {
    console.error(`FUXA's output, last lines:\n${tail(output)}`);
    throw err;
  } finally {
    await fuxa?.stop();
    await relay.stop();
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});
