#!/usr/bin/env node

// -----------------------------------------------------------------------------------------------------------------------------------------
// annke: the Annke cameras, through annkemqtt - a huustool tool, and on its own: ./annke.js <command>.
//
//   annke [status]                    the bridge, and each camera: online, its model, its light, whether it has an alarm
//   annke state                       each camera, its light and its alarm
//   annke sounds [camera]             a camera's alarm sounds: id, label, type (warning or prompt), what it says
//   annke alarm [camera] [sound]      sound it (a sound by id or label; left out, the camera's own; the camera left out: the one with
//                                     a speaker)
//   annke light [camera] [on|off] [minutes]
//                                     its white light on, for its minutes (left out, 10), then put back as it was; off: put back now
//                                     (the camera left out: the one with a white light, if there's one)
//   annke record [camera] [on|off] [seconds]
//                                     a recording to its card, for its seconds (left out, 60; 30 min at the most), then stopped; off:
//                                     stopped now (the camera left out: the one with a card, if there's one)
// -----------------------------------------------------------------------------------------------------------------------------------------

'use strict';

const PREFIX = 'annke';

const clock = (ts, seconds = false) =>
    new Date(ts * 1000).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });

// a camera's light, in words: "ir", "white (on until 17:05)", ...
function lightText(light) {
    if (!light) return 'no light';
    const mode = { irLight: 'ir', colorVuWhiteLight: 'white', close: 'off', eventIntelligence: 'on motion' }[light.mode] || light.mode;
    return `${mode}${light.on ? ` (on until ${clock(light.on.until)}, then ${light.on.restore})` : ''}`;
}

async function cameras(ctx) {
    return [...(await ctx.snapshot([`${PREFIX}/cameras/+`])).values()].map((m) => m.value).filter((v) => v && typeof v === 'object');
}

async function status(ctx) {
    const [{ checks }, all] = await Promise.all([ctx.bridgeStatus(module.exports), cameras(ctx)]);
    if (!all.length) checks.push({ what: 'cameras', level: 'off', text: `nothing on ${PREFIX}/cameras/+` });
    for (const c of all)
        checks.push({
            what: c.camera,
            level: c.online ? 'ok' : 'bad',
            text: `${c.online ? `online, ${c.model}, light: ${lightText(c.light)}, ${cardText(c)}, ${c.alarm ? `alarm: ${c.alarm.sounds.length} sounds` : 'no alarm'}` : `offline: ${c.error || '?'}`} (${ctx.fmt.since(c.ts)})`,
        });
    return checks;
}

// a camera's card, and a recording of ours on: "card (5.5 of 117.8 GB free)", "recording until 17:05", "no card"
function cardText(c) {
    if (!c.card) return 'no card';
    if (c.record?.on) return `recording until ${clock(c.record.on.until)}`;
    const gb = (mb) => (mb / 1024).toFixed(1);
    return `card ${c.card.status === 'ok' ? '' : `${c.card.status} `}(${gb(c.card.free)} of ${gb(c.card.capacity)} GB free)`;
}

// the words: [camera] [on|off] [a count], each in any order - for light and record
function onOffArgs(words, names, key) {
    const args = {};
    for (const word of words)
        if (names.includes(word)) args.camera = word;
        else if (/^(on|off)$/i.test(word)) args.on = word.toLowerCase() === 'on';
        else if (/^\d+$/.test(word)) args[key] = Number(word);
        else throw new Error(`'${word}': a camera (${names.join(', ')}), on or off, or ${key}`);
    return args;
}

// the words: [camera] [sound] - a camera named first if it's one of them, else the sound alone
function alarmArgs(words, names) {
    const args = {};
    if (words.length && names.includes(words[0])) args.camera = words.shift();
    if (words.length) args.sound = words.join(' ');
    return args;
}

module.exports = {
    name: 'annke',
    title: 'the Annke cameras',
    order: 85,
    bridge: { prefix: PREFIX, name: 'annkemqtt', host: 'workshop', requests: true },
    topics: [`${PREFIX}/#`],
    status,
    commands: {
        state: {
            help: 'each camera, its light, its card and its alarm',
            run: cameras,
            show: (ctx, all) =>
                ctx.table(
                    [
                        { title: 'camera' },
                        { title: 'host' },
                        { title: 'online' },
                        { title: 'model' },
                        { title: 'firmware' },
                        { title: 'light' },
                        { title: 'card' },
                        { title: 'alarm' },
                        { title: 'as of' },
                    ],
                    all.map((c) => [
                        c.camera,
                        c.host,
                        c.online ? ctx.level('ok', 'yes') : ctx.level('bad', `no: ${c.error || '?'}`),
                        c.model || '-',
                        c.firmware || '-',
                        c.light ? `${lightText(c.light)}${c.light.white ? '' : ', no white'}` : '-',
                        cardText(c),
                        c.alarm ? `${c.alarm.sounds.length} sounds, its own ${c.alarm.sound} x${c.alarm.times}` : '-',
                        ctx.fmt.since(c.ts),
                    ])
                ),
        },
        sounds: {
            help: "a camera's alarm sounds (the camera left out: the one with a speaker)",
            usage: '[camera]',
            run: async (ctx, words) => {
                const all = (await cameras(ctx)).filter((c) => c.alarm && (!words.length || c.camera === words[0]));
                if (!all.length) throw new Error(words.length ? `no camera '${words[0]}' with an alarm` : 'no camera with an alarm');
                return all.map((c) => ({ camera: c.camera, own: c.alarm.sound, times: c.alarm.times, sounds: c.alarm.sounds }));
            },
            show: (ctx, all) => {
                for (const c of all) {
                    ctx.print(`${ctx.C.bold}${c.camera}${ctx.C.reset}  ${ctx.C.dim}its own: ${c.own}, ${c.times} times${ctx.C.reset}`);
                    ctx.table(
                        [{ title: 'id', align: 'right' }, { title: 'label' }, { title: 'type' }, { title: 'the camera calls it' }],
                        c.sounds.map((s) => [String(s.id), s.id === c.own ? ctx.level('ok', s.label || '-') : s.label || '-', s.type, s.name]),
                        { indent: '  ' }
                    );
                }
            },
        },
        alarm: {
            help: "sound it: a sound by id or label (left out, the camera's own; the camera left out: the one with a speaker)",
            usage: '[camera] [sound]',
            write: true,
            run: async (ctx, words) => {
                const names = (await cameras(ctx)).map((c) => c.camera);
                return ctx.request(PREFIX, 'alarm', alarmArgs([...words], names), { timeout: 20000 });
            },
            show: (ctx, r) => ctx.print(`${r.camera}: sounded ${r.sound.id} ${r.sound.label || ''} (${r.sound.name})`),
        },
        light: {
            help: 'its white light on, for its minutes (left out, 10), then put back as it was; off: put back now (lit only in the dark)',
            usage: '[camera] [on|off] [minutes]',
            write: true,
            run: async (ctx, words) => {
                const names = (await cameras(ctx)).map((c) => c.camera);
                const args = onOffArgs(words, names, 'minutes');
                return ctx.request(PREFIX, 'light', args, { timeout: 40000 });
            },
            show: (ctx, r) =>
                ctx.print(
                    r.on
                        ? `${r.camera}: white${r.until ? ` until ${clock(r.until)}, then back to ${r.restore}` : `: ${r.note || 'on'}`}`
                        : `${r.camera}: back to ${r.mode}`
                ),
        },
        record: {
            help: 'a recording to its card, for its seconds (left out, 60; 30 min at the most), then stopped; off: stopped now',
            usage: '[camera] [on|off] [seconds]',
            write: true,
            run: async (ctx, words) => {
                const names = (await cameras(ctx)).map((c) => c.camera);
                return ctx.request(PREFIX, 'record', onOffArgs(words, names, 'seconds'), { timeout: 40000 });
            },
            show: (ctx, r) =>
                ctx.print(
                    r.on
                        ? `${r.camera}: recording since ${clock(r.since, true)}, until ${clock(r.until, true)}`
                        : `${r.camera}: stopped${r.seconds !== undefined ? `, after ${r.seconds}s` : `: ${r.note || ''}`}`
                ),
        },
    },
};

if (require.main === module) require('./include/huustool-lib.js').standalone(module.exports);
