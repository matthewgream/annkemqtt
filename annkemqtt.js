#!/usr/bin/env node

// -----------------------------------------------------------------------------------------------------------------------------------------
// annkemqtt: the Annke cameras over MQTT, and back - for now, their alarm: a camera with a speaker (wide) sounds one of its alarm sounds
// on request, as the camera's web page does with its Test button. The cameras run Hikvision's firmware, so this is over ISAPI, with
// digest auth.
//
//   <topic>/status             retained: online / offline (its will) - and afresh each refresh, its beat
//   <topic>/cameras/<name>     retained, each camera: {"camera","host","online","model","firmware","alarm","ts"} (and "error" when it
//                              can't be read) - alarm: {"sounds":[{"id","label","name","type"}],"sound":<id>,"times":<n>}, its sounds (type
//                              warning: Siren and spoken warnings, or prompt: a fixed tone - the app's Warning and Prompt) and the one it
//                              sounds on its own events ("custom": one uploaded) and how many times; or null: no speaker. Read at start,
//                              each refresh, and on request (refresh)
//   <topic>/request            {"id":"…","op":"alarm","camera":"wide","sound":1} - sound by id or label ("siren", "tinkle"), or left out:
//                              the camera's own; camera left out: the one with a speaker. It plays as the Test button plays it. And
//                              ping, describe, refresh (the huustool protocol: /opt/huusmon/HUUSTOOL.md)
//   <topic>/response           {"id","op","ok":true,"result":{"camera","sound":{"id","label","name"},"ts"},"ts"} or {"id","op","ok":false,"error","ts"}
//
// Settings: a key=value config file (--config <file>, default annkemqtt.cfg), each also a --key value flag:
//   mqtt-server=mqtt://localhost mqtt-client=annkemqtt mqtt-topic=annke (mqtt-username, mqtt-password: a broker's login, if it has one)
//   camera-<name>=<host> (each camera), username=, password= (the cameras' login: their ISAPI user)
//   requests=all|read|none (all: every op; read: the alarm refused; none: no requests taken)
//   refresh=43200 (seconds: each camera read afresh, and the status said again, on the clock - UTC 00:00 and 12:00) debug=false
// -----------------------------------------------------------------------------------------------------------------------------------------

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { spawn } = require('child_process');
const mqtt = require('mqtt');
const { Requests, RequestError } = require('./include/huustool-bridge.js');

const CONFIG_FILE_DEFAULT = 'annkemqtt.cfg';
const ISAPI_TIMEOUT = 15; // seconds, each request to a camera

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
function isapi(host, method, urlPath) {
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
                    `camera ${cam.name}: ${state.online ? `online, ${state.model} ${state.firmware}, ${state.alarm ? `alarm: ${state.alarm.sounds.length} sounds (its own: ${state.alarm.sound}, ${state.alarm.times} times)` : 'no alarm'}` : `offline: ${state.error}`} (${why})`
                );
            publish(`cameras/${cam.name}`, state, true);
        })
    );
}

// -----------------------------------------------------------------------------------------------------------------------------------------
// the requests
// -----------------------------------------------------------------------------------------------------------------------------------------

function cameraFind(r) {
    if (r.camera === undefined || r.camera === null || r.camera === '') {
        const able = Object.values(cameras).filter((c) => c.alarm);
        if (able.length === 1) return able[0];
        throw new RequestError(able.length ? `which camera? (${able.map((c) => c.camera).join(', ')})` : 'no camera with an alarm (or none read yet: refresh)');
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
    const cam = cameraFind(r);
    if (!cam.online) throw new RequestError(`${cam.camera} is offline${cam.error ? `: ${cam.error}` : ''}`);
    if (!cam.alarm) throw new RequestError(`${cam.camera} has no alarm (no speaker)`);
    const sound = soundFind(cam, r.sound);
    const previous = busy[cam.camera] || Promise.resolve();
    const run = previous
        .catch(() => {})
        .then(async () => {
            const response = await isapi(cam.host, 'PUT', `/ISAPI/Event/triggers/notifications/AudioAlarm/${sound.id}/test?format=json`);
            const answer = json(response.body);
            if (response.status !== 200 || (answer && answer.statusCode !== 1))
                throw new RequestError(`${cam.camera}: the camera refused it: ${reason(response)}`);
            console.log(`alarm: ${cam.camera}: sound ${sound.id} ${sound.label} ('${sound.name}')`);
            return { camera: cam.camera, sound: { id: sound.id, label: sound.label, name: sound.name }, ts: now() };
        });
    busy[cam.camera] = run;
    return run;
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
                { ok: c.online, host: c.host, alarm: Boolean(c.alarm), checked: c.ts, ...(c.error ? { error: c.error } : {}) },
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
        refresh: {
            args: '',
            help: 'each camera read afresh, and published',
            run: async () => {
                await camerasRefresh('requested');
                return { cameras: Object.values(cameras).map((c) => ({ camera: c.camera, online: c.online, alarm: Boolean(c.alarm) })) };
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
        client.publish(`${TOPIC}/status`, 'offline', { retain: true }, () => client.end(false, () => process.exit(0)));
        setTimeout(() => process.exit(0), 3000);
    });

console.log(`annkemqtt: cameras ${CAMERAS.map((c) => `${c.name} (${c.host})`).join(', ')}, to ${MQTT_SERVER} ${TOPIC}/#, refreshed every ${REFRESH}s`);
camerasRefresh('start').finally(refreshLater);
