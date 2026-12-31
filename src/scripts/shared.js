const DEVICE = 'iON Circuits';
const getTag = async (name) => { const id = await $getTagId(name, DEVICE); return id ? await $getTag(id) : null; };
const setTag = async (name, value) => { const id = await $getTagId(name, DEVICE); if (id) await $setTag(id, value); };

// FUXA compiles its scripts in a way that lets a plain require() find packages only in Node's
// global folders. So this loads @ionelectricity/lan from FUXA's server folder, where the README
// says to install it. When that fails, Device.Status says why.
let lan;
let failure = null;
try {
    lan = require('module').createRequire(__filename)('@ionelectricity/lan');
} catch (e) {
    failure = "Can't load @ionelectricity/lan. Install it in FUXA's server folder: " + e.message.split('\n')[0];
}
// 0.3 names channels and groups by id ('channel1', 'group1'), where 0.2 numbered them, and lists
// the ids in Channel and Group. The tags and the control script's parameters use those ids.
if (!failure && !(lan.Channel && lan.Group && typeof lan.SmartRelay?.prototype?.readGroups === 'function')) {
    failure = `These scripts need @ionelectricity/lan 0.3.0 or newer, which names channels and groups by id, and FUXA's server has ${lan.version || 'an older one'}. ` +
        'Install the newer one, then restart FUXA.';
}
if (failure) {
    await setTag('Device.Online', false);
    await setTag('Device.Status', failure);
    return failure;
}
const { SmartRelay } = lan;
// The relay groups' ids, group1 to group4. Groups are named, never numbered (ion-lan#7).
const GROUP_IDS = Object.values(lan.Group);

// The scripts share one connection per relay, so the relay gets one request at a time.
async function relayFromSettings() {
    const address = await getTag('Config_IP');
    if (!address || address === '0') return null;
    const https = String((await getTag('Config_HTTPS')) || '').trim().toLowerCase();
    const options = {};
    const passcode = await getTag('Config_Passcode');
    if (passcode) options.passcode = String(passcode);
    if (https === 'true' || https === 'false') options.https = https === 'true';
    const files = { caCert: 'Config_CA_File', clientCert: 'Config_Client_Cert_File', clientKey: 'Config_Client_Key_File' };
    for (const [option, tag] of Object.entries(files)) {
        const file = await getTag(tag);
        if (file) options[option] = String(file);
    }
    const relays = global.ionLanRelays || (global.ionLanRelays = new Map());
    const key = JSON.stringify([String(address), options]);
    let shared = relays.get(String(address));
    if (!shared || shared.key !== key) {
        if (shared) shared.relay.close();
        shared = { key, relay: new SmartRelay(String(address), options) };
        relays.set(String(address), shared);
    }
    return shared.relay;
}
