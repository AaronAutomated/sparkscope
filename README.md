# Sparkscope

By [Onyx Automation](https://onyxautomation.ai).

An MQTT client and topic explorer with a first-class Sparkplug B decoder. Saved connection
profiles, a live topic tree, subscribe and publish tabs, and a large payload viewer you can
select, filter, sort and copy from.

## Run

```sh
docker compose up -d --build      # serves http://<host>:8590
```

Or without Docker (Node 20+): `npm install && npm start`.

### Desktop app (standalone, works offline)

The same server and UI packaged with Electron: the server runs inside the app on a private
localhost port, so nothing but the MQTT connection leaves the machine.

```sh
# builds dist/Sparkscope-<version>-portable.exe, -setup.exe and .AppImage
docker run --rm -u 1000:1000 -v "$PWD":/project -w /project -e HOME=/tmp \
  -e CSC_IDENTITY_AUTO_DISCOVERY=false electronuserland/builder:wine \
  npx electron-builder --linux AppImage --win portable nsis --x64
```

- The builds are unsigned: Windows shows a SmartScreen prompt on first run (More info -> Run anyway).
- Profiles live in the user's app-data folder (File -> Open data folder). Saved passwords and client
  keys are encrypted with the OS credential store (DPAPI on Windows).
- Tools -> Start demo broker runs simulated plain and Sparkplug traffic locally and connects to it.

Try the web service with simulated traffic: `npm run demo` starts a broker on `mqtt://127.0.0.1:18830`
with plain and Sparkplug B traffic; add a profile for it and connect.

## What it does

- **Connection profiles**: mqtt / mqtts / ws / wss, MQTT 3.1, 3.1.1 and 5, username + password,
  TLS with CA / client certificate / key, client ID, keep alive, clean session, auto reconnect,
  topic filters to subscribe on connect.
- **Topics**: live topic tree with message and topic counts, last value previews,
  filter, flat topics list, keyboard navigation.
- **Message viewer**: Auto / Sparkplug B / JSON / text / hex / base64 decoders, per-topic history
  (last 100), Live / Paused, wrap, Copy, Copy raw, Download, maximize. Live updates are held
  while you are selecting text.
- **Sparkplug B**: full Tahu schema (all scalar types, arrays, DataSets, Templates, PropertySets,
  metadata, compressed payloads). Aliases in DATA messages are resolved to names from the BIRTH.
  64-bit values are shown exactly, not as `{low, high}` pairs.
- **Sparkplug**: group → edge node → device with online state, bdSeq, sequence tracking,
  the merged current value of every metric, one-click rebirth request, and health checks for the
  spec violations that silently break Ignition (see `docs/SPARKPLUG.md`).
- **Sparkplug writes**: the pencil on any metric row publishes an NCMD/DCMD for it (name, alias or
  both; datatype and range are checked before anything is sent).
- **Subscribe**: add and remove subscriptions, message table in arrival order with filter, pause
  and autoscroll.
- **Publish / payload editor**: text and JSON (validated as you type), hex, base64, and Sparkplug B
  written as JSON and encoded to protobuf, with a metric row editor and a Sparkplug topic builder.
  "To Publish" on any captured message, including Sparkplug ones, loads it for editing and resending.
- **Saved messages**: named topic + payload sets you can load or send with one click
  (`data/messages.json`).
- **Quick connect**: `host:port` or a `mqtt(s)://` / `ws(s)://` URL without saving a profile.
- **Broker Status**: summary cards and a table of whatever the broker publishes under `$SYS/`.
- **Log**: connection and subscription events.

## Security

There is no login. Anyone who can reach the port can use the saved broker connections.
Broker passwords and client keys are stored in `data/profiles.json` (mode 600) and are never
sent back to the browser. Keep the port on a trusted network.

## Layout

```
server/index.js      HTTP + WebSocket server, MQTT connection, profiles
server/store.js      topic store with bounded history (STORE_MB, default 256)
server/sparkplug.js  Sparkplug B decoder, alias tables, node/device state, health checks
public/              UI (plain ES modules, no build step)
server/demo.js       demo broker + traffic simulator (npm run demo, or the app's Tools menu)
electron/main.js     desktop shell
test/                unit tests (npm test)
```

## License

Copyright © 2026 Onyx Automation. All rights reserved. Not licensed for redistribution.
