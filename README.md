# Sparkscope

An MQTT client and topic explorer with a first-class Sparkplug B decoder. Saved connection
profiles, a live topic tree, subscribe and publish tabs, and a large payload viewer you can
select, filter, sort and copy from.

## Run

```sh
docker compose up -d --build      # serves http://<host>:8590
```

Or without Docker (Node 20+): `npm install && npm start`.

Try it with simulated traffic: `npm run demo` starts a broker on `mqtt://127.0.0.1:18830`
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
- **Subscribe**: add and remove subscriptions, message table in arrival order with filter, pause
  and autoscroll.
- **Publish**: text, hex or base64 payloads, QoS, retain, history of what was sent.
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
test/                unit tests (npm test) and the demo broker/simulator (npm run demo)
```
