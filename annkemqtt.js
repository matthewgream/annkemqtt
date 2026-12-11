#!/usr/bin/env node

// -----------------------------------------------------------------------------------------------------------------------------------------
// annkemqtt: the Annke cameras over MQTT, and back - for now, their alarm and their light: a camera with a speaker (wide) sounds one of
// its alarm sounds on request, as the camera's web page does with its Test button; and a camera with a white light (wide, front) has it on
// for a while, then put back as it was. The cameras run Hikvision's firmware, so this is over ISAPI, with digest auth.
//
//   <topic>/status             retained: online / offline (its will) - and afresh each refresh, its beat
//   <topic>/cameras/<name>     retained, each camera: {"camera","host","online","model","firmware","light","alarm","ts"} (and "error" when
//                              it can't be read) - light: {"white","mode","on"}: whether it has a white light, its mode at night (irLight,
//                              colorVuWhiteLight: white, close, ...) and, when it's one of ours on, {"since","until","restore"}; or null:
//                              no light. alarm: {"sounds":[{"id","label","name","type"}],"sound":<id>,"times":<n>}, its sounds (type
//                              warning: Siren and spoken warnings, or prompt: a fixed tone - the app's Warning and Prompt) and the one it
//                              sounds on its own events ("custom": one uploaded) and how many times; or null: no speaker. Read at start,
//                              each refresh, and on request (refresh); and again as a light goes on and back
//   <topic>/request            {"id":"…","op":"alarm","camera":"wide","sound":1} - sound by id or label ("siren", "tinkle"), or left out:
//                              the camera's own; camera left out: the one with a speaker. It plays as the Test button plays it.
//                              {"id":"…","op":"light","camera":"wide","on":true,"minutes":10} - its white light on, for its minutes (1 to
//                              120, left out 10; again while it's on: from now), then its mode put back (unless changed since); "on":false,
//                              put back now. A mode, not a switch: it lights only at the camera's night. And ping, describe, refresh (the
//                              huustool protocol: /opt/huusmon/HUUSTOOL.md)
//   <topic>/response           {"id","op","ok":true,"result":{...},"ts"} or {"id","op","ok":false,"error","ts"} - alarm's result:
//                              {"camera","sound":{"id","label","name"},"ts"}; light's: {"camera","on","until","restore"|"mode","ts"}
//
// Settings: a key=value config file (--config <file>, default annkemqtt.cfg), each also a --key value flag:
//   mqtt-server=mqtt://localhost mqtt-client=annkemqtt mqtt-topic=annke (mqtt-username, mqtt-password: a broker's login, if it has one)
//   camera-<name>=<host> (each camera), username=, password= (the cameras' login: their ISAPI user)
//   requests=all|read|none (all: every op; read: the alarm and light refused; none: no requests taken)
//   refresh=43200 (seconds: each camera read afresh, and the status said again, on the clock - UTC 00:00 and 12:00) debug=false
//   state=/var/lib/annkemqtt/lights.json (each light on, kept so it's put back after a crash too; empty: not kept)
// -----------------------------------------------------------------------------------------------------------------------------------------

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { spawn } = require('child_process');
const mqtt = require('mqtt');
const { Requests, RequestError } = require('./include/huustool-bridge.js');

const CONFIG_FILE_DEFAULT = 'annkemqtt.cfg';
const ISAPI_TIMEOUT = 15; // seconds, each request to a camera
const LIGHT = '/ISAPI/Image/channels/1/supplementLight'; // its light at night: irLight, colorVuWhiteLight (white), close, ...
const WHITE = 'colorVuWhiteLight';
const LIGHT_MINUTES = 10; // a light's minutes, left out
const LIGHT_MINUTES_MAX = 120;
const LIGHT_RETRY = 60; // seconds, before a light put back that couldn't be is tried again

// each sound's label, by what the camera calls it (labelled by ear, on wide - an I91ET, 2026-12-11); one not here gets its name, as a label
const LABELS = {
    'Siren': 'siren',
    'Warning,this is a restricted area': 'restricted_area',
    'Warning,this is a restricted area,please keep away': 'restricted_area_keep_away',
    'Warning,this is a no-parking zone': 'no_parking_zone',
    'Warning,this is a no-parking zone,please keep away': 'no_parking_zone_keep_away',
    'Attention please.The area is under surveillance': 'area_under_surveillance_attention',
    'Welcome,Please notice that the area is under surveillance': 'area_under_surveillance_welcome',
    'Welcome': 'welcome',
    'Danger!Please keep away': 'please_keep_away_danger',
    '(Siren)&Danger,please keep away': 'please_keep_away_danger_siren',
    'Audio Warning': 'warning_klaxxon',
    'Beep Sound': 'tinkle',
};
const labelOf = (name) =>
    LABELS[name] ||
    String(name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '');

// -----------------------------------------------------------------------------------------------------------------------------------------
// -----------------------------------------------------------------------------------------------------------------------------------------

function configLoad(argv) {
    const flags = {};
    for (let i = 2; i < argv.length; i++)
        if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    const file = flags.config || CONFIG_FILE_DEFAULT;
    const config = {};
    try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            const text = line.trim();
            const equals = text.indexOf('=');
            if (text && !text.startsWith('#') && equals > 0) config[text.slice(0, equals).trim()] = text.slice(equals + 1).trim();
        }
    } catch (e) {
        console.error(`config: could not load '${file}': ${e.message}`);
    }
    delete flags.config;
    Object.assign(config, flags);
    console.log(
        `config: file='${file}', ` +
            Object.entries(config)
                .map(([k, v]) => `${k}='${/password/.test(k) ? '***' : v}'`)
                .join(', ')
    );
    return config;
}

const config = configLoad(process.argv);
const MQTT_SERVER = config['mqtt-server'] || 'mqtt://localhost';
const MQTT_CLIENT = config['mqtt-client'] || 'annkemqtt';
const TOPIC = config['mqtt-topic'] || 'annke';
const USERNAME = config.username;
const PASSWORD = config.password;
const POLICY = config.requests || 'all';
const REFRESH = Math.max(Number(config.refresh) || 43200, 60);
const STATE_FILE = config.state === undefined ? '/var/lib/annkemqtt/lights.json' : config.state;
const DEBUG = config.debug === 'true' || config.debug === '1';
const CAMERAS = Object.entries(config)
    .filter(([k, v]) => k.startsWith('camera-') && v)
    .map(([k, v]) => ({ name: k.slice('camera-'.length), host: v }));

if (!CAMERAS.length || !USERNAME || !PASSWORD) {
    console.error('config: camera-<name>=<host> (one at least), username and password are needed');
    process.exit(1);
}

const now = () => Math.floor(Date.now() / 1000);

// -----------------------------------------------------------------------------------------------------------------------------------------
// ISAPI, through curl (digest auth); the credentials on its stdin (-K -), so they never show in the process list
// -----------------------------------------------------------------------------------------------------------------------------------------

const CURL_AUTH = `user = "${`${USERNAME}:${PASSWORD}`.replace(/[\\"]/g, '\\$&')}"\n`;

// { status, body }: the camera's answer, whatever its status (an error's body says why); throws if it couldn't be reached
function isapi(host, method, urlPath, body) {
    return new Promise((resolve, reject) => {
        const child = spawn(
            'curl',
            [
                '-sS',
                '--digest',
                '-K',
                '-',
                '-X',
                method,
                '--connect-timeout',
                '5',
                '-m',
                String(ISAPI_TIMEOUT),
                '-w',
                '\n%{http_code}',
                ...(body === undefined ? [] : ['-H', 'Content-Type: application/xml', '--data-binary', body]),
                `http://${host}${urlPath}`,
            ],
            {
                timeout: (ISAPI_TIMEOUT + 5) * 1000,
            }
        );
        let out = '',
            err = '';
        child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `curl exited ${code ?? signal}`));
            const cut = out.lastIndexOf('\n');
            resolve({ status: Number(out.slice(cut + 1)), body: out.slice(0, cut) });
        });
        child.stdin.on('error', () => {}); // curl gone before it read its login (killed): its close says so
        child.stdin.end(CURL_AUTH);
    });
}

const tag = (xml, name) => (new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml) || [])[1];

function json(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// an ISAPI error's reason, from its body (JSON or XML): "notSupport", "Invalid Operation", ...
function reason(response) {
    const j = json(response.body);
    const sub = j ? j.subStatusCode || j.statusString : tag(response.body, 'subStatusCode') || tag(response.body, 'statusString');
    return `HTTP ${response.status}${sub ? ` (${sub})` : ''}${response.status === 401 ? ': the login?' : ''}`;
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// the cameras: each read for what it is and what it can sound
// -----------------------------------------------------------------------------------------------------------------------------------------

const cameras = Object.fromEntries(CAMERAS.map((c) => [c.name, { camera: c.name, host: c.host, online: false, ts: 0 }]));
const busy = {}; // camera -> the promise of its request in hand: one at a time each

async function cameraRead(cam) {
    const state = { camera: cam.name, host: cam.host, online: false };
    try {
        const info = await isapi(cam.host, 'GET', '/ISAPI/System/deviceInfo');
        if (info.status !== 200) throw new Error(`deviceInfo: ${reason(info)}`);
        Object.assign(state, {
            online: true,
            model: tag(info.body, 'model'),
            firmware: [tag(info.body, 'firmwareVersion'), tag(info.body, 'firmwareReleasedDate')].filter(Boolean).join(' '),
        });
        // its light: whether it has a white one, the mode it's in, and whether it's one of ours, on for a while
        state.light = null;
        const light = await isapi(cam.host, 'GET', `${LIGHT}/capabilities`);
        const modes = light.status === 200 ? /<supplementLightMode[^>]*opt="([^"]*)"[^>]*>([^<]*)</.exec(light.body) : null;
        if (modes) state.light = { white: modes[1].split(',').includes(WHITE), mode: modes[2], on: litView(cam.name) };
        state.alarm = null;
        const cap = await isapi(cam.host, 'GET', '/ISAPI/Event/triggers/notifications/AudioAlarm/capabilities?format=json');
        const sounds = cap.status === 200 ? json(cap.body)?.AudioAlarmCap?.audioTypeListCap : null;
        if (Array.isArray(sounds) && sounds.length) {
            // its sounds, one list: the warnings (its alert sounds: Siren, and spoken ones), then the prompt (a fixed tone) - as the app
            // has them, Warning and Prompt; its own, the one it sounds on its events: a warning, the prompt, or one uploaded (custom)
            const warnings = new Set((json(cap.body).AudioAlarmCap.AlertAudioTypeListCap || []).map((s) => s.alertAudioID));
            const set = await isapi(cam.host, 'GET', '/ISAPI/Event/triggers/notifications/AudioAlarm?format=json');
            const own = set.status === 200 ? json(set.body)?.AudioAlarm : null;
            const list = sounds.map((s) => ({
                id: s.audioID,
                label: labelOf(s.audioDescription),
                name: s.audioDescription,
                type: warnings.has(s.audioID) ? 'warning' : 'prompt',
            }));
            const sound =
                own?.audioClass === 'alertAudio'
                    ? own.alertAudioID
                    : own?.audioClass === 'promptAudio'
                      ? list.find((s) => s.type === 'prompt')?.id
                      : own?.audioClass === 'customAudio'
                        ? 'custom'
                        : own?.audioID;
            state.alarm = { sounds: list, sound: sound ?? null, times: own?.alarmTimes ?? null };
        }
    } catch (e) {
        state.error = e.message;
    }
    state.ts = now();
    return state;
}

async function camerasRefresh(why) {
    await Promise.all(
        CAMERAS.map(async (cam) => {
            const state = await cameraRead(cam);
            const was = cameras[cam.name];
            cameras[cam.name] = state;
            if (state.online !== was.online || state.error !== was.error || DEBUG)
                console.log(
                    `camera ${cam.name}: ${state.online ? `online, ${state.model} ${state.firmware}, ${state.alarm ? `alarm: ${state.alarm.sounds.length} sounds (its own: ${state.alarm.sound}, ${state.alarm.times} times)` : 'no alarm'}, ${state.light ? `light: ${state.light.mode}${state.light.white ? ' (has white)' : ''}` : 'no light'}` : `offline: ${state.error}`} (${why})`
                );
            publish(`cameras/${cam.name}`, state, true);
        })
    );
}

// a camera's own work, one at a time: a request, or a light put back
function serial(name, work) {
    const run = (busy[name] || Promise.resolve()).catch(() => {}).then(work);
    busy[name] = run;
    return run;
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// the lights: a camera's white light, on for a while and then put back to the mode it was in (its IR, most likely). Each one on is kept in
// the state file, so a light is put back after a crash too; and put back when the bridge stops. Its light is a mode, not a switch: on
// only at night (the camera's own night), and when it's in that mode, it stays on all night
// -----------------------------------------------------------------------------------------------------------------------------------------

const lit = {}; // camera -> {restore, since, until, timer}: a light on, of ours

const litView = (name) => (lit[name] ? { since: lit[name].since, until: lit[name].until, restore: lit[name].restore } : null);

let stateWarned = false;
function litSave() {
    if (!STATE_FILE) return;
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(Object.keys(lit).map((name) => [name, litView(name)]))) + '\n');
        stateWarned = false;
    } catch (e) {
        if (!stateWarned) console.error(`light: the state file '${STATE_FILE}' couldn't be kept (a light on would stay on after a crash): ${e.message}`);
        stateWarned = true;
    }
}

function litLoad() {
    if (!STATE_FILE || !fs.existsSync(STATE_FILE)) return;
    try {
        for (const [name, held] of Object.entries(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}))
            if (cameras[name] && held && held.restore) {
                lit[name] = { restore: held.restore, since: held.since, until: held.until };
                console.log(
                    `light: ${name}: on when the bridge last stopped, to be put back to ${held.restore} ${held.until > now() ? `at ${new Date(held.until * 1000).toISOString()}` : 'now'}`
                );
                litLater(name);
            }
    } catch (e) {
        console.error(`light: the state file '${STATE_FILE}' couldn't be read: ${e.message}`);
    }
}

// the camera's light settings: {mode, body}
async function lightRead(cam) {
    const got = await isapi(cam.host, 'GET', LIGHT);
    const mode = got.status === 200 ? tag(got.body, 'supplementLightMode') : undefined;
    if (!mode) throw new RequestError(`${cam.camera}: its light couldn't be read: ${reason(got)}`);
    return { mode, body: got.body };
}

// the camera's light mode set (and the mode it was in, returned) - all else as it is; only if it's in the mode 'from', when that's given
async function lightMode(cam, mode, from) {
    const { mode: was, body } = await lightRead(cam);
    if (was === mode || (from && was !== from)) return was;
    const put = await isapi(cam.host, 'PUT', LIGHT, body.replace(/<supplementLightMode>[^<]*</, `<supplementLightMode>${mode}<`));
    if (put.status !== 200 || tag(put.body, 'statusCode') !== '1') throw new RequestError(`${cam.camera}: the camera refused it: ${reason(put)}`);
    return was;
}

// the camera's record, its light as it is now, published again (once it's been read: until then, the first read has it)
function lightShow(name, mode) {
    const cam = cameras[name];
    if (!cam.light) return;
    Object.assign(cam.light, mode ? { mode } : {}, { on: litView(name) });
    cam.ts = now();
    publish(`cameras/${name}`, cam, true);
}

function litLater(name) {
    const held = lit[name];
    clearTimeout(held.timer);
    held.timer = setTimeout(() => lightBack(name, 'its time').catch(() => {}), Math.max(held.until - now(), 0) * 1000);
}

// a light of ours put back to the mode it was in - unless it's been changed since (it's no longer white): left as it is. If the camera
// can't be reached, tried again, until it is
async function lightBack(name, why) {
    const held = lit[name];
    if (!held) return null;
    clearTimeout(held.timer);
    try {
        const was = await serial(name, () => lightMode(cameras[name], held.restore, WHITE));
        delete lit[name];
        litSave();
        const mode = was === WHITE ? held.restore : was;
        console.log(
            `light: ${name}: ${was === WHITE ? `put back to ${held.restore}` : `left as it is: ${was}, not white since`} (${why}), on ${Math.round((now() - held.since) / 60)} min`
        );
        lightShow(name, mode);
        return mode;
    } catch (e) {
        console.error(`light: ${name}: couldn't be put back to ${held.restore} (${why}): ${e.message} - again in ${LIGHT_RETRY}s`);
        held.timer = setTimeout(() => lightBack(name, 'again').catch(() => {}), LIGHT_RETRY * 1000);
        throw e;
    }
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// the requests
// -----------------------------------------------------------------------------------------------------------------------------------------

// the camera named, else the one camera able to (able: what it needs, what) - if there's only one
function cameraFind(r, able, what) {
    if (r.camera === undefined || r.camera === null || r.camera === '') {
        const ones = Object.values(cameras).filter(able);
        if (ones.length === 1) return ones[0];
        throw new RequestError(ones.length ? `which camera? (${ones.map((c) => c.camera).join(', ')})` : `no camera with ${what} (or none read yet: refresh)`);
    }
    const cam = cameras[String(r.camera)];
    if (!cam) throw new RequestError(`no camera '${r.camera}' (there's ${Object.keys(cameras).join(', ')})`);
    return cam;
}

// a sound by id (1, "1"), label ("siren", "tinkle") or name: the whole name, else the one name it's in ("beep" - case aside);
// left out, the camera's own
function soundFind(cam, wanted) {
    const sounds = cam.alarm.sounds;
    const list = () => sounds.map((s) => `${s.id} ${s.label}`).join(', ');
    if (wanted === undefined || wanted === null || wanted === '') {
        const own = sounds.find((s) => s.id === cam.alarm.sound);
        if (!own) throw new RequestError(`which sound? (${list()})`);
        return own;
    }
    const text = String(wanted).trim().toLowerCase();
    if (/^\d+$/.test(text)) {
        const s = sounds.find((x) => x.id === Number(text));
        if (!s) throw new RequestError(`no sound ${text} on ${cam.camera} (${list()})`);
        return s;
    }
    const labelled = sounds.find((s) => s.label === text);
    if (labelled) return labelled;
    const exact = sounds.filter((s) => s.name.toLowerCase() === text);
    const within = exact.length ? exact : sounds.filter((s) => s.name.toLowerCase().includes(text));
    if (within.length === 1) return within[0];
    throw new RequestError(`${within.length ? `'${wanted}' is more than one sound` : `no sound '${wanted}'`} on ${cam.camera} (${list()})`);
}

async function opAlarm(r) {
    const cam = cameraFind(r, (c) => c.alarm, 'an alarm');
    if (!cam.online) throw new RequestError(`${cam.camera} is offline${cam.error ? `: ${cam.error}` : ''}`);
    if (!cam.alarm) throw new RequestError(`${cam.camera} has no alarm (no speaker)`);
    const sound = soundFind(cam, r.sound);
    return serial(cam.camera, async () => {
        const response = await isapi(cam.host, 'PUT', `/ISAPI/Event/triggers/notifications/AudioAlarm/${sound.id}/test?format=json`);
        const answer = json(response.body);
        if (response.status !== 200 || (answer && answer.statusCode !== 1)) throw new RequestError(`${cam.camera}: the camera refused it: ${reason(response)}`);
        console.log(`alarm: ${cam.camera}: sound ${sound.id} ${sound.label} ('${sound.name}')`);
        return { camera: cam.camera, sound: { id: sound.id, label: sound.label, name: sound.name }, ts: now() };
    });
}

function onOff(value) {
    if (value === undefined || value === null || value === '') return true;
    const text = String(value).trim().toLowerCase();
    if (['true', 'on', '1'].includes(text)) return true;
    if (['false', 'off', '0'].includes(text)) return false;
    throw new RequestError(`on: true or false (on, off), not '${value}'`);
}

// on: white, for its minutes (again while it's on: its minutes from now), then put back; off: put back now
async function opLight(r) {
    const cam = cameraFind(r, (c) => c.light?.white, 'a white light');
    const on = onOff(r.on);
    let minutes = LIGHT_MINUTES;
    if (r.minutes !== undefined && r.minutes !== null && r.minutes !== '') {
        minutes = Number(r.minutes);
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > LIGHT_MINUTES_MAX)
            throw new RequestError(`minutes: 1 to ${LIGHT_MINUTES_MAX}, not '${r.minutes}'`);
    }
    if (!cam.online) throw new RequestError(`${cam.camera} is offline${cam.error ? `: ${cam.error}` : ''}`);
    if (!cam.light?.white) throw new RequestError(`${cam.camera} has no white light`);
    const name = cam.camera;
    if (!on) {
        if (lit[name]) return { camera: name, on: false, mode: await lightBack(name, 'requested'), ts: now() };
        const was = (await serial(name, () => lightRead(cam))).mode;
        if (was === WHITE) throw new RequestError(`${name}: its white light is its own setting, not one of ours: change it on the camera`);
        return { camera: name, on: false, mode: was, ts: now() };
    }
    const was = await serial(name, () => lightMode(cam, WHITE));
    if (!lit[name] && was === WHITE) {
        lightShow(name, WHITE);
        return { camera: name, on: true, until: null, mode: WHITE, note: 'already white: its own setting, left as it is', ts: now() };
    }
    const until = now() + Math.round(minutes * 60);
    lit[name] = lit[name] ? Object.assign(lit[name], { until }) : { restore: was, since: now(), until };
    litSave();
    litLater(name);
    lightShow(name, WHITE);
    console.log(`light: ${name}: white for ${minutes} min, then back to ${lit[name].restore}`);
    return { camera: name, on: true, until, restore: lit[name].restore, ts: now() };
}

const requests = new Requests({
    name: 'annkemqtt',
    policy: POLICY,
    debug: DEBUG,
    publish: async (subtopic, payload) => publish(subtopic, payload),
    ping: () => ({
        link: Object.fromEntries(
            Object.values(cameras).map((c) => [
                c.camera,
                {
                    ok: c.online,
                    host: c.host,
                    alarm: Boolean(c.alarm),
                    light: c.light ? (lit[c.camera] ? 'on' : c.light.white ? 'white' : 'ir') : null,
                    checked: c.ts,
                    ...(c.error ? { error: c.error } : {}),
                },
            ])
        ),
    }),
    ops: {
        alarm: {
            args: "camera (left out: the one with a speaker), sound (id or label; left out: the camera's own)",
            help: "sound the camera's alarm: one of its sounds, as its Test button does",
            write: true,
            run: opAlarm,
        },
        light: {
            args: `camera (left out: the one with a white light), on (true or false; left out: true), minutes (1 to ${LIGHT_MINUTES_MAX}; left out: ${LIGHT_MINUTES})`,
            help: "the camera's white light: on for its minutes (at night: the camera's night), then put back as it was; off, put back now",
            write: true,
            run: opLight,
        },
        refresh: {
            args: '',
            help: 'each camera read afresh, and published',
            run: async () => {
                await camerasRefresh('requested');
                return {
                    cameras: Object.values(cameras).map((c) => ({ camera: c.camera, online: c.online, alarm: Boolean(c.alarm), light: c.light || null })),
                };
            },
        },
    },
});

// -----------------------------------------------------------------------------------------------------------------------------------------
// MQTT
// -----------------------------------------------------------------------------------------------------------------------------------------

const client = mqtt.connect(MQTT_SERVER, {
    clientId: `${MQTT_CLIENT}-${crypto.randomBytes(3).toString('hex')}`,
    will: { topic: `${TOPIC}/status`, payload: 'offline', retain: true },
    reconnectPeriod: 5000,
    ...(config['mqtt-username'] ? { username: config['mqtt-username'], password: config['mqtt-password'] } : {}),
});
client.on('connect', () => {
    console.log(`mqtt: connected to ${MQTT_SERVER}, publishing ${TOPIC}/#${requests.enabled ? `, requests on ${TOPIC}/request (${POLICY})` : ''}`);
    if (requests.enabled) client.subscribe(`${TOPIC}/request`);
    publish('status', 'online', true);
});
client.on('error', (e) => console.error(`mqtt: ${e.message}`));
client.on('message', (topic, message) => {
    if (topic === `${TOPIC}/request`) requests.handle(message.toString()).catch((e) => console.error(`request: ${e.message}`));
});

function publish(subtopic, object, retain = false) {
    client.publish(`${TOPIC}/${subtopic}`, typeof object === 'string' ? object : JSON.stringify(object), { retain });
}

// each camera afresh, and the status said again, on the clock (a status said once, at the connection, is gone from a few days' archive)
let refreshTimer = null;
function refreshLater() {
    const next = (Math.floor(now() / REFRESH) + 1) * REFRESH;
    refreshTimer = setTimeout(
        () => {
            publish('status', 'online', true);
            camerasRefresh(`every ${REFRESH}s`).finally(refreshLater);
        },
        (next - now()) * 1000
    );
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// -----------------------------------------------------------------------------------------------------------------------------------------

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
        if (stopping) return;
        stopping = true;
        console.log('stopping');
        clearTimeout(refreshTimer);
        // each light of ours put back first (one that can't be stays in the state file, for the next start)
        Promise.all(Object.keys(lit).map((name) => lightBack(name, 'stopping').catch(() => clearTimeout(lit[name]?.timer)))).finally(() =>
            client.publish(`${TOPIC}/status`, 'offline', { retain: true }, () => client.end(false, () => process.exit(0)))
        );
        setTimeout(() => process.exit(0), (ISAPI_TIMEOUT * 2 + 5) * 1000);
    });

console.log(`annkemqtt: cameras ${CAMERAS.map((c) => `${c.name} (${c.host})`).join(', ')}, to ${MQTT_SERVER} ${TOPIC}/#, refreshed every ${REFRESH}s`);
litLoad();
camerasRefresh('start').finally(refreshLater);
