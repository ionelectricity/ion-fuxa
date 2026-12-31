// Switches a relay group, sets its mode or releases it, when a view runs this script with two
// parameters:
// - group: the group's id, group1 to group4, as the tags name it, or all for every group the
//   relay has. Groups are named, never numbered (ion-lan#7): a number such as 2 is refused, and
//   the answer names the id to write;
// - command: on or off to switch the group; schedule, manual_override or managed to set its mode;
//   release to release a locked group.
// A group takes on and off in manual override (and in a schedule override, on firmware built for
// it). A protection trip or a switch on the relay's panel locks a group, which then takes only
// release: that puts it in manual override, with its relays as they are. The script checks the
// groups first, and sends nothing to the relay when the command can't work. It returns what
// happened, and writes it, after the time, into the tag Device.LastCommand, which a view can show.
const COMMANDS = new Map([
    ['on', 'on'], ['true', 'on'], ['off', 'off'], ['false', 'off'],
    ['schedule', 'schedule'], ['manual_override', 'manual_override'], ['managed', 'managed'],
    ['release', 'release'],
]);
// A parameter's value as text, without the quotes a user may type around it. FUXA passes a
// parameter that has no value as the parameter itself.
const typed = (value) => (value === null || value === undefined || typeof value === 'object' ? '' : String(value))
    .trim().replace(/^["']|["']$/g, '').trim();
const given = (value) => typed(value).toLowerCase();
const shown = (value) => (typed(value) === '' ? 'empty' : JSON.stringify(typeof value === 'string' ? typed(value) : value));
const and = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0]);
const modeOf = (g) => (g.modeCause ? `${g.mode}, ${g.modeCause}` : g.mode);
// "group2 (fault, overvoltage)", "group1 (schedule) and group3 (managed)"
const listing = (groups, about = modeOf) => and(groups.map((g) => `${g.group} (${about(g)})`));
const DONE = {
    on: 'is now on',
    off: 'is now off',
    schedule: 'now follows its schedule',
    manual_override: 'is now in manual override',
    managed: 'is now under demand management',
};

/**
 * The group a run names: { id: 'group2' }, { id: undefined } for all, or { refusal } with what to
 * write instead. A group is written as its id, as the tags name it; all may be in any case.
 */
function groupOf(value) {
    const written = typed(value);
    if (written.toLowerCase() === 'all') return { id: undefined };
    if (GROUP_IDS.includes(written)) return { id: written };
    // The id the value most likely stands for: 2, "group_2" (the device's own key), "Group2" or
    // "group 2" for group2.
    const meant = /^(?:group)?[\s_-]?([1-4])$/i.exec(written);
    const hint = !meant ? ''
        : /^[1-4]$/.test(written) ? ` Groups are named, not numbered: write "group${meant[1]}", not ${shown(value)}.`
            : ` Did you mean "group${meant[1]}"?`;
    return { refusal: `The parameter group must be group1 to group4, or all; it was ${shown(value)}.${hint} Nothing was sent.` };
}

// The package's advice names its own methods, such as setMode(RelayMode.MANUAL_OVERRIDE, 'group2').
// It reaches this script only when the relay changed between the checks below and the command,
// and a view runs this script instead, so the advice names the command to run.
const inFuxaTerms = (message) => String(message)
    .replace(/released with setMode\(RelayMode\.MANUAL_OVERRIDE, [^)]*\)/g, 'released with the command release')
    .replace(/setMode\(RelayMode\.MANUAL_OVERRIDE, [^)]*\)/g, 'run the command manual_override')
    .replace(/ Wait for setMode\(\) to resolve, or until modePending is null\./g, ' Try again in a few seconds.');

async function control() {
    const choice = groupOf(group);
    if (choice.refusal) return choice.refusal;
    const target = choice.id; // undefined: every group the relay has
    const action = COMMANDS.get(given(command).replace(/[\s-]+/g, '_'));
    if (!action) {
        return 'The parameter command must be on, off, schedule, manual_override, managed or release; ' +
            `it was ${shown(command)}. Nothing was sent.`;
    }
    const switching = action === 'on' || action === 'off';
    const goal = action === 'release' ? 'manual_override' : action; // the mode a mode command asks for

    let relay;
    try {
        relay = await relayFromSettings();
    } catch (e) {
        return 'Control Error: ' + e.message;
    }
    if (!relay) return 'IP not set. Nothing was sent.';
    try {
        const current = await relay.readGroups(); // the groups that exist, keyed by id
        const chosen = target === undefined ? Object.values(current)
            : Object.prototype.hasOwnProperty.call(current, target) ? [current[target]] : [];
        if (chosen.length === 0 && target === undefined) return 'The relay reports no group. Nothing was sent.';
        if (chosen.length === 0) {
            const existing = Object.keys(current).join(', ') || 'none';
            return `${target} has no channels, so it doesn't exist. The relay's groups: ${existing}. Nothing was sent.`;
        }
        const locked = chosen.filter((g) => g.locked);
        if (action === 'release' && locked.length === 0) {
            return `${target === undefined ? 'No group is' : `${target} isn't`} locked. Nothing was sent.`;
        }
        // Only release releases a lock, so that a mode button can't clear a protection trip by the way.
        if (action !== 'release' && locked.length > 0) {
            const they = locked.length > 1;
            return `${listing(locked)} ${they ? 'are' : 'is'} locked. Find out why, then release ${they ? 'them' : 'it'} ` +
                'with the command release. Nothing was sent.';
        }
        const asked = action === 'release' ? locked : chosen;
        // While a group's mode is changing, the relay takes no switch command for it, and no other mode.
        const changing = asked.filter((g) => g.modePending !== null && (switching || g.modePending !== goal));
        if (changing.length > 0) {
            return `${listing(changing, (g) => `${g.mode} to ${g.modePending}`)} ${changing.length > 1 ? 'are' : 'is'} ` +
                'still changing mode. Try again in a few seconds. Nothing was sent.';
        }
        let reading;
        if (switching) {
            const on = action === 'on';
            const refused = chosen.filter((g) => !g.switchable);
            if (refused.length > 0) {
                const they = refused.length > 1;
                return `${listing(refused)} ${they ? "don't" : "doesn't"} take on or off in ${they ? 'these modes' : 'this mode'}: ` +
                    `set ${they ? 'them' : 'it'} to manual_override first. Nothing was sent.`;
            }
            // An earlier command, from this script or from another app, may still be moving the relays the other way.
            const busy = chosen.filter((g) => g.pending !== null && g.pending !== on);
            if (busy.length > 0) {
                return `${listing(busy)} ${busy.length > 1 ? 'are' : 'is'} still carrying out an earlier command to switch ` +
                    `${on ? 'off' : 'on'}. Try again in a few seconds. Nothing was sent.`;
            }
            // The package waits the 3 seconds the relay needs after a mode change, sends one command,
            // and finishes once the relay reports the new state, which can take up to 10 seconds.
            reading = await (on ? relay.turnOn(target) : relay.turnOff(target));
        } else {
            // The package sends nothing when the groups have the mode already, and finishes once the
            // relay reports the new mode.
            reading = await relay.setMode(goal, action === 'release' ? asked.map((g) => g.group) : target);
        }
        await writeReading(reading);
        if (action === 'release') {
            const they = locked.length > 1;
            return `Released ${listing(locked)}: ${they ? 'they are' : 'it is'} now in manual override, ` +
                `with ${they ? 'their' : 'its'} relays as they were.`;
        }
        return `${target === undefined ? 'Every group' : target} ${DONE[action]}.`;
    } catch (e) {
        if (e.name === 'CommandTimeoutError') {
            const groups = e.groups && e.groups.length > 0 ? and(e.groups) : 'the groups';
            // The package gives up before sending when another command is still under way.
            if (/nothing was sent/i.test(e.message)) {
                return `Another command for ${groups} was still under way, so nothing was sent. Try again in a few seconds.`;
            }
            if (!switching) return `The relay didn't report the new mode of ${groups} in time. It may still get there.`;
            return `The relay didn't report the switch of ${groups} in time. It keeps the command, and may still carry it out.`;
        }
        if (e.name === 'DeviceNotReadyError') return 'The relay is still starting. Try again in a few seconds.';
        return 'Control Error: ' + inFuxaTerms(e.message);
    }
}

// One run at a time per relay, in the order FUXA's server starts them. A view's button can run
// this script more than once, such as manual_override and then on, and FUXA starts those runs
// together: each run checks the groups once the run before it is done.
const queues = global.ionLanControl || (global.ionLanControl = new Map());
const queue = String(await getTag('Config_IP'));
const run = (queues.get(queue) || Promise.resolve()).then(control);
queues.set(queue, run.catch(() => {}));
const text = await run;
await setTag('Device.LastCommand', `${new Date().toTimeString().slice(0, 8)} ${text}`);
return text;
