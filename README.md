# Sparkscope

By [Onyx Automation](https://onyxautomation.ai).

An MQTT client and topic explorer with a first-class Sparkplug B decoder. Saved connection
profiles, a live topic tree, subscribe and publish tabs, and a large payload viewer you can
select, filter, sort and copy from.

![Topics tab: the live topic tree on the left and a decoded Sparkplug B birth message on the right](docs/screenshots/topics.png)

![Sparkplug tab in the dark theme: edge nodes and devices on the left, the current metrics of one device on the right](docs/screenshots/sparkplug.png)

Both screenshots show the built-in demo broker (Tools -> Start Demo Broker and Connect).

## Run

Sparkscope is a desktop app for Windows and Linux. It works offline: the server runs inside the
app on a private localhost port, so nothing but the MQTT connection leaves the machine.

- The builds are unsigned: Windows shows a SmartScreen prompt on first run (More info -> Run anyway).
- Profiles live in the user's app-data folder (File -> Open Data Folder). Saved passwords and client
  keys are encrypted with the OS credential store (DPAPI on Windows).
- Tools -> Start Demo Broker and Connect runs simulated plain and Sparkplug traffic locally and connects to it.

### Build the installers

```sh
# builds dist/Sparkscope-<version>-portable.exe, -setup.exe and .AppImage
mkdir -p .build-home    # wine needs a home directory owned by the build user
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/project -v "$PWD/.build-home":/build-home \
  -w /project -e HOME=/build-home -e CSC_IDENTITY_AUTO_DISCOVERY=false \
  electronuserland/builder:wine \
  npx electron-builder --linux AppImage --win portable nsis --x64
```

### Run from source

With Node 20+: `npm install && npm start` serves the same UI at `http://localhost:8590` for
development. `npm run demo` starts a broker on `mqtt://127.0.0.1:18830` with plain and Sparkplug B
traffic; add a profile for it and connect.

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

## Diagnostics for scripts and AI assistants

The Sparkplug engine also runs without the UI. All three routes below produce the same report:
broker, subscriptions, every edge node and device, and the health findings against each node.
Reports never contain passwords; they do contain broker addresses, topic and metric names, and
metric values when you ask for them.

### Copy diagnostics (UI)

**Sparkplug tab -> Copy diagnostics** (desktop: Tools -> Copy Diagnostic Report) puts a readable
summary plus the full report as JSON on the clipboard, ready to paste into a ticket, an email or
an AI assistant. Tick *with values* to include the current value of every metric.

### `sparkscope check` (command line)

Connects, watches for a while, prints the report and exits.

```sh
node server/cli.js check --url mqtts://broker.example.com:8883 --username viewer --seconds 30
node server/cli.js check --profile "plant broker" --format text
```

- Exit code 0: healthy. 1: findings at or above `--fail-on` (default `error`). 2: could not run.
- JSON goes to stdout and progress to stderr, so the output pipes cleanly into other tools.
- Pass the password in the `SPARKSCOPE_PASSWORD` environment variable.
- `--rebirth` asks nodes whose NBIRTH was not seen to rebirth. That publishes an NCMD, so it is
  off unless you ask for it. Without it, a node that was already running shows as unverified
  (`summary.healthy` is `null`) because its birth checks have not run.
- `node server/cli.js --help` lists every option.

### MCP server (AI assistants)

`node server/cli.js mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server on
stdio. An assistant that supports MCP can then connect to a broker and read what Sparkscope sees:
`connect`, `wait`, `list_nodes`, `get_findings`, `get_metrics`, `list_topics`, `get_messages`,
`diagnostic_report` and a few more.

```json
{
  "mcpServers": {
    "sparkscope": { "command": "node", "args": ["/path/to/sparkscope/server/cli.js", "mcp"] }
  }
}
```

- It is read-only by default. Add `--allow-write` to expose `request_rebirth`, the one tool that
  publishes to the broker.
- It keeps its own broker connection, separate from the UI, and runs entirely on your machine.
  What the assistant reads through it goes to whichever AI service that assistant uses, so only
  point it at brokers whose data you are allowed to share.
- It needs Node 20+ and a checkout of this repository; the packaged desktop app does not include it.
- Saved profiles are readable (`list_profiles`), but passwords the desktop app encrypted with the
  OS credential store are not; the assistant has to be given those.

## Security

The desktop app listens on localhost only, accepts only its own window, and encrypts saved
passwords and client keys with the OS credential store.

Running from source with `npm start` is for development: it listens on localhost only and has
no login. Broker passwords and client keys are stored in `data/profiles.json` (mode 600) and are
never sent back to the browser. Setting `HOST=0.0.0.0` exposes it to the network, where anyone
who can reach the port can use the saved broker connections.

## Layout

```
server/index.js      HTTP + WebSocket server, MQTT connection, profiles
server/cli.js        command line: web server, `check`, `mcp`
server/session.js    one MQTT connection + store + Sparkplug state, without the web server
server/report.js     the diagnostic report shared by the UI, `check` and the MCP server
server/mcp.js        MCP server on stdio
server/connection.js profile -> MQTT connection options
server/store.js      topic store with bounded history (STORE_MB, default 256)
server/sparkplug.js  Sparkplug B decoder, alias tables, node/device state, health checks
public/              UI (plain ES modules, no build step)
server/demo.js       demo broker + traffic simulator (npm run demo, or the app's Tools menu)
electron/main.js     desktop shell
test/                unit tests (npm test)
```

## Caution

Sparkscope can publish to any topic and write Sparkplug NCMD/DCMD commands. On a live system
those writes reach real equipment. Check the broker, topic and value before you send, and use
credentials that cannot publish when you only mean to watch.

## License

Copyright © 2026 Onyx Automation LLC. Sparkscope is source-available under the
[PolyForm Shield License 1.0.0](LICENSE.md): you may use, modify and share it free of charge
for any purpose, including at work, except to provide a product or service that competes with it.

The Sparkplug B protobuf schema embedded in `server/sparkplug.js` is derived from
[Eclipse Tahu](https://github.com/eclipse-tahu/tahu) and stays under the Eclipse Public
License 2.0. Dependency licences are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Sparkscope is an independent project. It is not affiliated with, endorsed by or certified by the
Eclipse Foundation, OASIS, Inductive Automation or any broker vendor. Sparkplug is a trademark of
the Eclipse Foundation, MQTT of OASIS, and Ignition of Inductive Automation; other names belong to
their owners.
