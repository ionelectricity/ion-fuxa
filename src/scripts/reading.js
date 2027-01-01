// Writes a reading to the tags: each channel's measurements, and each relay group's state and
// mode, under their ids, as in channel1.Voltage and group1.Mode. The package keys both by id:
// reading.channels has the four channels, and reading.groups the groups that exist. A group exists
// while a channel is in it. The tags of a group without channels are emptied, and its Exists tag
// is false, so that a view can hide it.
const groupName = (g) => `${g.group}: ${g.channels.join(', ')}`; // "group1: channel1, channel2"

async function writeReading(reading) {
    for (const channel of Object.values(reading.channels)) {
        const tag = `${channel.channel}.`;
        await setTag(tag + 'Voltage', channel.voltage);
        await setTag(tag + 'Current', channel.current);
        await setTag(tag + 'ActivePower', channel.activePower);
        await setTag(tag + 'ApparentPower', channel.apparentPower);
        await setTag(tag + 'PowerFactor', channel.powerFactor);
        await setTag(tag + 'Frequency', channel.frequency);
        await setTag(tag + 'EnergyImport', channel.energyImported);
        await setTag(tag + 'EnergyExport', channel.energyExported);
        await setTag(tag + 'THD_V', channel.voltageThd);
        await setTag(tag + 'THD_I', channel.currentThd);
        await setTag(tag + 'Relay', channel.relayOn);
        await setTag(tag + 'Group', channel.group);
    }
    for (const id of GROUP_IDS) {
        const g = Object.prototype.hasOwnProperty.call(reading.groups, id) ? reading.groups[id] : undefined;
        const tag = `${id}.`;
        await setTag(tag + 'Exists', Boolean(g));
        await setTag(tag + 'Name', g ? groupName(g) : '');
        await setTag(tag + 'Channels', g ? g.channels.join(', ') : '');
        await setTag(tag + 'Relay', g ? g.on : false);
        await setTag(tag + 'Pending', !g || g.pending === null ? '' : g.pending ? 'on' : 'off');
        await setTag(tag + 'Mode', g ? g.mode : '');
        await setTag(tag + 'ModeCause', (g && g.modeCause) || '');
        await setTag(tag + 'ModePending', (g && g.modePending) || '');
        await setTag(tag + 'Locked', g ? g.locked : false);
        await setTag(tag + 'Switchable', g ? g.switchable : false);
    }
    // An installer can regroup the channels while FUXA runs. The tags follow, and FUXA's log
    // gets one line.
    const layout = Object.values(reading.groups).map(groupName).join('; ');
    const layouts = global.ionLanGroupLayouts || (global.ionLanGroupLayouts = new Map());
    const before = layouts.get(DEVICE);
    if (before !== undefined && before !== layout) console.log(`${DEVICE}: the relay groups changed. Now ${layout}.`);
    layouts.set(DEVICE, layout);
}
