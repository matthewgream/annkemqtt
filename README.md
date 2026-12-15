# annkemqtt

The house's Annke cameras over MQTT, and back. For now, three things: their **alarm**, their **light** and a **recording**. A camera
with a speaker (here, wide) sounds one of its alarm sounds — a siren, a spoken warning, a prompt tone (a tinkle) — on request, as the
Test button in the camera's web page and app does. A camera with a white light (wide, front) has it on for a while, then put back as
it was. A camera with a card (front, side) records to it for a while — 30 minutes at the most — and annkepull fetches it with the
event clips. Each camera's state is published, retained: whether it's online, its model, its light, its card, and the sounds it
has, labelled. And beside it,
`annkeconf` keeps the cameras' settings: a snapshot of each camera's whenever they change.

One of four tools for a house's Annke cameras: three keep an archive of their clips, each working on what the one before
left, and one drives the cameras themselves:

| | |
|---|---|
| [annkepull](https://github.com/matthewgream/annkepull) | fetches the event clips from the cameras' SD cards into the archive, every 2 hours by day, 4 by night |
| [annkescan](https://github.com/matthewgream/annkescan) | flags the people, animals and vehicles in each clip, with reports to MQTT; and vehicles and people at the wide camera, as its stills come, with what is looked for at each camera switched over MQTT; and, once they are old, removes the clips with nothing in them (annkeprune) |
| [annkeserv](https://github.com/matthewgream/annkeserv) | browses the archive over HTTP, with what annkescan found |
| **annkemqtt** | the cameras over MQTT, and back: their alarm (a siren, spoken warnings, a prompt tone) sounded, their white light on for a while, and a recording to their cards, on request, for the house console; and keeps each camera's settings, a snapshot when they change (annkeconf) |

The archive's three share nothing but its files (`<archive>/<camera>/<YYYYMMDD>/recording_<...>.mp4`, with annkescan's
`.json` and `.jpg` beside each clip), and annkemqtt nothing but the cameras, so each runs on its own.

And one of a small family of single-purpose bridges (plejdtomqtt, yaletomqtt, evoaira100sg3tomqtt, ...) that share a config
convention and the house's request protocol, huustool's.

## How it works

The cameras run Hikvision's firmware, so this is over ISAPI, with digest auth (through curl: the login on its stdin, never in the
process list):

1. at start, every `refresh` seconds on the clock (by default 00:00, 06:00, 12:00 and 18:00 UTC), and on request, each camera is read: its model
   and firmware (`/ISAPI/System/deviceInfo`), its light (`/ISAPI/Image/channels/1/supplementLight/capabilities`: its modes, and the
   one it's in), its card (`/ISAPI/ContentMgmt/Storage`: there, its status, its space), and, if it has a speaker, its sounds and the one it sounds on its own events
   (`/ISAPI/Event/triggers/notifications/AudioAlarm/capabilities`, `…/AudioAlarm`); published retained, and the status said again;
2. an alarm request sounds a sound: `PUT /ISAPI/Event/triggers/notifications/AudioAlarm/<sound>/test?format=json`, no body — the
   call the Test button makes (found in the camera's web page). The number picks the sound, whichever the camera's own is, and the
   camera's settings aren't touched;
3. a light request sets the camera's light mode, `/ISAPI/Image/channels/1/supplementLight` (read, its mode changed, put back), to
   `colorVuWhiteLight`, and after its minutes back to the mode it was in;
4. a record request starts a manual recording, `PUT /ISAPI/ContentMgmt/record/control/manual/start/tracks/101`, and after its
   seconds stops it (`…/stop/tracks/101`). One request at a time per camera.

## The light, and a recording

The cameras have no switch for their light: no trigger like the alarm's Test, no outputs; there's only its **mode** at night —
`irLight` (here, wide's and front's), `colorVuWhiteLight` (white, all night), `eventIntelligence` (white on motion), `close`. So a
light request changes the mode, for its minutes, and then puts it back; it lights only when the camera is in its night (its
day/night switch), and the white is as bright as the camera's own setting for it. Tried on wide, 2026-12-11.

A recording is the camera's own manual recording: to its card, on the main stream's track (101) as its event clips are, with its
pre-record (5 s) before it, and marked `manual` — so annkepull, which fetches every type from that track, fetches it with them. It
goes on until it's stopped, so the bridge stops it after its seconds: 1 to 1800 (left out, 60); asked again while it's on, its
seconds from then, but never past 30 minutes from its start. Tried on front, 2026-12-11.

A light left white would be on all night, and a recording left on would fill the card, so the bridge makes sure each is undone:

- each light on and recording on is kept in a state file (`state`, `/var/lib/annkemqtt/state.json`): after a crash or a reboot, the
  bridge undoes it when it starts (or at its time, if that's still to come);
- when the bridge stops, it undoes each first (`KillMode=mixed`: its curls left to finish);
- a camera that can't be reached at its time is tried again each minute, until it is;
- and a light whose mode was changed meanwhile (in the app, the web page) — not white any more — is left as it is.

The camera's settings snapshots (annkeconf, every 2 hours) may catch a light on: one snapshot white, the next one back.

## Sounds

As wide (an Annke C800 I91ET, firmware V5.8.10) has them. The app shows them as two types: **Warning** (Siren, and the spoken ones)
and **Prompt** (one fixed tone). The labels were given by ear; a sound the bridge doesn't know gets its name as a label.

| id | label | type | the camera calls it |
|---|---|---|---|
| 1 | `siren` | warning | Siren |
| 2 | `restricted_area` | warning | Warning,this is a restricted area |
| 3 | `restricted_area_keep_away` | warning | Warning,this is a restricted area,please keep away |
| 4 | `no_parking_zone` | warning | Warning,this is a no-parking zone |
| 5 | `no_parking_zone_keep_away` | warning | Warning,this is a no-parking zone,please keep away |
| 6 | `area_under_surveillance_attention` | warning | Attention please.The area is under surveillance |
| 7 | `area_under_surveillance_welcome` | warning | Welcome,Please notice that the area is under surveillance |
| 8 | `welcome` | warning | Welcome |
| 9 | `please_keep_away_danger` | warning | Danger!Please keep away |
| 10 | `please_keep_away_danger_siren` | warning | (Siren)&Danger,please keep away |
| 11 | `warning_klaxxon` | warning | Audio Warning |
| 12 | `tinkle` | prompt | Beep Sound |

The camera also takes one uploaded sound of its own (custom, up to 256 KB); not used here yet.

## MQTT

| topic | retained | |
|---|---|---|
| `annke/status` | yes | `online` or `offline` (its will); again each `refresh` |
| `annke/cameras/<name>` | yes | each camera — see below |
| `annke/request` | — | requests to it — see below |
| `annke/response` | no | each request's answer |

```
annke/cameras/wide   {"camera":"wide","host":"webcam-wide.local","online":true,"model":"I91ET","firmware":"V5.8.10 build 250429",
                      "light":{"white":true,"mode":"colorVuWhiteLight","on":{"since":…,"until":…,"restore":"irLight"}},
                      "card":null,"record":null,
                      "alarm":{"sounds":[{"id":1,"label":"siren","name":"Siren","type":"warning"},…],"sound":1,"times":5},"ts":…}
annke/cameras/front  {"camera":"front",…,"online":true,"model":"I91DM",…,"light":{"white":true,"mode":"irLight","on":null},
                      "card":{"status":"ok","capacity":120580,"free":5632},"record":{"on":{"since":…,"until":…}},"alarm":null,"ts":…}
annke/cameras/side   {"camera":"side",…,"online":true,"model":"I91BL",…,"light":{"white":false,"mode":"close","on":null},
                      "card":{"status":"ok",…},"record":{"on":null},"alarm":null,"ts":…}
```

`light.white`: whether it has a white light; `light.mode` its mode now; `light.on`, a light of ours on: since, until, and the mode it
goes back to (null: none). `card`: its status, capacity and free space in MB (null: no card); `record` null: it can't record (no
card, or one not ok), else `record.on`, a recording of ours on: since, until (null: none). `alarm.sound` is the one the camera sounds on its own events (`"custom"`: an uploaded one), `alarm.times`
how many times it does; `alarm` null: no speaker. A camera that can't be read: `"online":false,"error":"…"`.

Requests, the huustool protocol: `{"id":…,"op":…,…}` on `annke/request`, answered on `annke/response` with the same `id`:

```
mosquitto_pub -t annke/request -m '{"id":"a1","op":"alarm","camera":"wide","sound":"siren"}'
mosquitto_pub -t annke/request -m '{"id":"a2","op":"alarm","sound":2}'            the camera with a speaker (there's one)
mosquitto_pub -t annke/request -m '{"id":"a3","op":"alarm"}'                      and its own sound
mosquitto_pub -t annke/request -m '{"id":"l1","op":"light","camera":"wide","minutes":5}'   white for 5 minutes
mosquitto_pub -t annke/request -m '{"id":"l2","op":"light","camera":"wide","on":false}'   put back now
mosquitto_pub -t annke/request -m '{"id":"v1","op":"record","camera":"front","seconds":120}'   a recording, 2 minutes
mosquitto_pub -t annke/request -m '{"id":"v2","op":"record","camera":"front","on":false}'   stopped now
mosquitto_pub -t annke/request -m '{"id":"r1","op":"refresh"}'                    each camera read afresh, and published

annke/response  {"id":"a1","op":"alarm","ok":true,"result":{"camera":"wide","sound":{"id":1,"label":"siren","name":"Siren"},"ts":…},"ts":…}
annke/response  {"id":"a2","op":"alarm","ok":false,"error":"no sound 'x' on wide (1 siren, 2 restricted_area, …)","ts":…}
annke/response  {"id":"l1","op":"light","ok":true,"result":{"camera":"wide","on":true,"until":…,"restore":"irLight","ts":…},"ts":…}
annke/response  {"id":"l2","op":"light","ok":true,"result":{"camera":"wide","on":false,"mode":"irLight","ts":…},"ts":…}
annke/response  {"id":"v1","op":"record","ok":true,"result":{"camera":"front","on":true,"since":…,"until":…,"ts":…},"ts":…}
annke/response  {"id":"v2","op":"record","ok":true,"result":{"camera":"front","on":false,"since":…,"seconds":14,"ts":…},"ts":…}
```

`sound` is an id, a label, or the camera's name for it (whole, or a word in only one: `"beep"`); left out, the camera's own.
`camera` left out: the one camera with a speaker. For a light, `minutes` 1 to 120 (left out, 10; asked again while it's on, its
minutes from then), `on` left out: true; `camera` left out: the one camera with a white light — here there are two, so it's
named. A light already white by the camera's own setting is left as it is (and not put back). For a recording, `seconds`, `on` as
the light's; `camera` left out: the one camera with a card (here two: named); stopped with none of ours on, it's stopped anyway (one
started in the app). And `ping` (the bridge, its cameras), `describe` (its ops). Each alarm, light and recording is logged.

`requests=read` refuses the alarm, the light and a recording (the bridge still answers ping, describe and refresh);
`requests=none` takes no requests.

On the command line, through huustool (`huustool annke …`) or on its own (`./annke.js …`):

    annke                         the bridge, and each camera
    annke state                   each camera, its light, its card and its alarm
    annke sounds [camera]         its sounds: id, label, type, the camera's name
    annke alarm [camera] [sound]  sound it
    annke light [camera] [on|off] [minutes]
                                  its white light on for its minutes (10), then put back; off: put back now
    annke record [camera] [on|off] [seconds]
                                  a recording to its card for its seconds (60; 30 min at most), then stopped; off: now

## annkeconf: the cameras' configurations

`annkeconf` keeps each camera's settings: every settings page it answers over ISAPI (the device, its network and access, video
and image, motion and tamper detection, what events trigger, the recording schedule, the card), one XML file a page, saved as
a dated snapshot whenever any of them differs from the last one:

    <configs>/<camera>/<YYYYMMDD-HHMMSS>/<page>.xml     (page: its ISAPI path, / as -)
    <configs>/<camera>/latest -> the newest

So a change -- made in the app, the web UI, by a reset, or from here -- can be found (`diff -r` two snapshots) and undone (PUT
the page back to `/ISAPI/<page>`). It runs every 2 hours (`annkeconf.timer`, on the half hour), and on demand with
`make configs`. Values that change by themselves (the clock, the card's free space) are kept but not compared; a page a
camera doesn't answer (403/404/500: not on its model) is left out.

It uses annkemqtt's config: every `camera-<name>`, the login, and `configs=<dir>` (default `/opt/annkemqtt/configs`). The
snapshots hold the cameras' network, cloud, FTP and mail settings and user names, so they are kept 700/600 and out of git.
It was annkepull's until 2026-12-11, run before each pull; it moved here to sit beside what changes the cameras' settings.

The camera's own backup file (`/ISAPI/System/configurationData`) isn't taken: its export wants a secret key in a form this
firmware (V5.7.1) doesn't document, and answers `cfgFileSecretKeyError`.

Why: on 2026-11-26 a settings change from the app left side's motion-detection area empty (its `gridMap` all zeros), and the
camera recorded nothing for ten days with every setting looking right.

## Build and install

Node 22 or newer and npm (the one dependency is `mqtt`), and curl. annkeconf needs node and curl alone.

    make                    # npm ci
    make test               # run against the local .cfg, with debug
    make lint               # node --check
    make format             # prettier

**Host-specific config convention:** the Makefile installs `annkemqtt.<hostname>.cfg` if it exists, otherwise the generic
`annkemqtt.cfg`. A host config holds the cameras' login, so it's in `.gitignore` and installed root-only.

    make install            # config  -> /etc/default/annkemqtt (mode 600)
                            # bridge  -> /usr/local/lib/annkemqtt (with its npm dependency), linked in /usr/local/bin
                            # unit    -> annkemqtt.service (enabled, restarted): annkemqtt /etc/default/annkemqtt
                            # tool    -> /usr/local/lib/huustool/annke.js (huustool's)
                            # annkeconf -> /usr/local/bin/annkeconf, annkeconf.timer (every 2 hours)
    make restart
    make configs            # the cameras' configurations now: a snapshot of each that changed

## Configuration

A `key=value` config file (the first argument, default `/etc/default/annkemqtt`); each key is also a `--key value` flag
after it.

| key | default | |
|---|---|---|
| `mqtt-server` | `mqtt://localhost` | broker URL |
| `mqtt-client` | `annkemqtt` | client id (prefix) |
| `mqtt-topic` | `annke` | the topics' prefix |
| `mqtt-username`, `mqtt-password` | | the broker's login, if it has one |
| `camera-<name>` | | each camera: its host (name or address) |
| `username`, `password` | | the cameras' login (an ISAPI user) |
| `requests` | `all` | `all`: every op; `read`: the alarm, the light and a recording refused; `none`: no requests taken |
| `state` | `/var/lib/annkemqtt/state.json` | each light and recording on, kept so it's undone after a crash too (empty: not kept) |
| `configs` | `/opt/annkemqtt/configs` | annkeconf: where the snapshots are kept |
| `refresh` | `21600` | seconds between the cameras read afresh and the status said again (on the clock; min 60) |
| `debug` | `false` | log each camera at each read, and every request |

## License

CC BY-NC-SA 4.0 — see [LICENSE](LICENSE).
