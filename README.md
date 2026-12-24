# Rradmon

A monitor for Reticulum LoRa networks. Rradmon shows what the network around
you is doing: every packet heard with its RSSI and SNR, the nodes and their
announces, channel noise and utilisation, and a map of nodes whose position is
known. Everything is stored in a local SQLite database, so there is history as
well as a live view.

Rradmon only listens. It never transmits on the radio.

Status: early (0.5.1). It runs well on the author's bench; expect rough edges.

## How it hears the network

Rradmon itself is one program with a web UI. What it hears comes from
receivers, called observers. It can use any mix of these:

```
RNode on USB ───────────────────────┐
Rrobs (ESP32, Wi-Fi) ───┐           │
Rrnodemon (beside rnsd)─┼── MQTT ───┴──> rradmon run ──> database ──> web UI
rradmon observe ────────┘
```

MQTT goes through a broker such as Mosquitto, or through Rradmon's built-in
one.

| Observer | What it is | Radio | Reaches Rradmon by | Hears |
|---|---|---|---|---|
| **RNode on USB** | An RNode plugged into the machine running Rradmon | A dedicated RNode | USB serial | Every frame, including the halves of split packets |
| **[Rrobs](https://github.com/dkmr27/Rrobs)** | Receive-only firmware for ESP32-S3 boards with an SX1262 (Heltec V3, V4, LilyGO T3S3, XIAO S3) | The board's own | Wi-Fi and MQTT, or USB like an RNode | Every frame, including split halves |
| **[Rrnodemon](https://github.com/dkmr27/Rrnodemon)** | A small Python program between rnsd and the RNode rnsd already uses | None extra: it shares rnsd's RNode, which keeps working as before | MQTT | Whole packets only (the RNode joins split packets itself) |
| **`rradmon observe`** | Rradmon on another PC or Raspberry Pi, publishing what its RNode hears | A dedicated RNode | MQTT | Every frame, including split halves |

Start with one and add more whenever you like. With several, Rradmon matches
what each one heard, so you can see which observer heard which node, and how
well. All observers must listen on the same channel (frequency, bandwidth,
spreading factor and coding rate) as Rradmon; it ignores any that do not.

Getting started with each is below, after Install.

## What you see

- **Live**: one row per packet, expanding to every reception of it (which
  observer, RSSI, SNR, hops, relay). Packet type, destination, announce
  details and proofs are decoded where Reticulum leaves them readable.
  Filters narrow it by packet hash, destination, transmitting node (hash or
  name) and observer, and stay live as new packets arrive. Click a packet to
  inspect it: every byte in hex, coloured by field, with what each field
  means. Encrypted parts are labelled but cannot be read. This needs the
  packet's bytes, so with "Store payloads" off it works for announces only.
- **Nodes**: every destination heard, searchable by name or hash, with announce
  rates and best signal. A node page has signal history per observer and
  announce history. The admin can give any node a name and a position by hand
  (for nodes that announce none, or a better one); they are used everywhere
  instead of the announced ones, and the node page shows both. The admin can
  also delete a node (Delete node on its page): its destinations, signal
  history and what was set by hand go, and the frames heard from it stay in
  the live feed unless "Also delete the packets it sent" is ticked. A node
  that is heard again shows up again.
- **Observers**: each receiver with its noise floor and channel utilisation
  over time, and the nodes it hears directly.
- **Map**: nodes that publish a position (Reticulum interface discovery), and
  nodes or observers you place by hand. Click an observer to draw lines to the
  nodes it heard, coloured by average SNR. Drag the bar under the map to
  change its height; your browser remembers it.

Most Reticulum traffic is encrypted and data packets carry no sender address,
so Rradmon shows what is visible on air and makes the best of it.

## Requirements

- At least one observer from the table above.
- For an RNode on USB (or with `rradmon observe`): tested with RNode firmware
  1.86 on a LilyGO T3S3 (ESP32) and on
  an nRF52 board. Rradmon uses the RNode's promiscuous mode, which also shows
  split frames, but on nRF52 boards (RAK4631 and others) firmware 1.86 turns
  it on and then delivers nothing. Use `-promisc=false` there: you then see
  whole packets only, without split-frame detail. Rradmon warns when the
  channel is busy but promiscuous mode has delivered nothing for two minutes.
- Windows, macOS or Linux, including a Raspberry Pi. Nothing else to install.
  A Docker image is also available for servers (see Docker).
- For observers over MQTT: a broker such as Mosquitto, or Rradmon's built-in
  one (`-mqtt-listen`), which needs nothing else installed.

## Install

Download the archive for your platform from the
[releases](https://github.com/dkmr27/Rradmon/releases), unpack it, and run
`rradmon` from a terminal. Each archive holds one program file.

| Platform | Archive |
|---|---|
| Windows (most PCs) | `rradmon-<version>-windows-amd64.zip` |
| Windows on ARM | `rradmon-<version>-windows-arm64.zip` |
| Linux PC | `rradmon-<version>-linux-amd64.tar.gz` |
| Raspberry Pi 3, 4, 5 with 64-bit OS | `rradmon-<version>-linux-arm64.tar.gz` |
| Any Raspberry Pi with 32-bit OS (Zero included) | `rradmon-<version>-linux-armv6.tar.gz` |
| Mac with Apple silicon | `rradmon-<version>-macos-arm64.tar.gz` |
| Intel Mac | `rradmon-<version>-macos-amd64.tar.gz` |

Check a download against `rradmon-<version>-SHA256SUMS` if you like:
`sha256sum -c` on Linux, `shasum -a 256 -c` on macOS, or `Get-FileHash` in
PowerShell.

Platform notes:

- **Windows**: the program is not signed, so SmartScreen may warn on first
  run (More info, then Run anyway). The RNode needs its USB serial driver
  (CP210x or CH340, depending on the board); it then appears as a COM port.
- **macOS**: the program is not signed, so macOS blocks it the first time.
  Either right-click it in Finder and choose Open, or run
  `xattr -d com.apple.quarantine rradmon` once.
- **Linux**: your user needs access to the serial port. On Debian, Ubuntu
  and Raspberry Pi OS: `sudo usermod -aG dialout $USER`, then log out and in.

### As a service on Linux (Raspberry Pi and others)

To have Rradmon start at boot and restart if it stops, install it as a
systemd service. In the folder of an unpacked Linux archive:

```
sudo ./install.sh
```

Or, without downloading anything first (it fetches the latest release for
this machine and checks its checksum):

```
curl -fsSLO https://raw.githubusercontent.com/dkmr27/Rradmon/main/install.sh
sudo sh install.sh
```

A new install asks for:

- the RNode's serial port;
- the network's radio settings;
- whether other machines may open the web UI;
- whether to run the built-in MQTT broker;
- an external MQTT broker that observers publish to, with its user and
  password if it needs them (the password is not shown as you type it, and
  is kept in `/etc/rradmon/mqtt_password`, readable only by Rradmon);
- the admin password.

Pressing Enter keeps the value shown in brackets. The settings are kept in
`/etc/rradmon/rradmon.conf`; after changing them, run
`sudo systemctl restart rradmon`. The database is
`/var/lib/rradmon/rradmon.db`, and the log is in `journalctl -u rradmon -f`.

- **Update:** run the installer again. It keeps the settings and the
  database, replaces the program and restarts it. `--version 0.4.0` installs
  a given release instead of the latest.
- **External broker, later:** `sudo sh install.sh --mqtt` sets or changes
  it (or removes it, answering `none`), then restarts Rradmon.
- **Admin password, later:**
  `sudo -u rradmon rradmon admin -db /var/lib/rradmon/rradmon.db set-password`
- **Remove:** `sudo sh install.sh --uninstall` removes the program and the
  service. It leaves the database, the settings and the `rradmon` user.

#### Moving a database you already have into the service

Updates never need this: the installer keeps the service's database. It is
for when you ran Rradmon by hand before (with its `rradmon.db` in some
folder) and want the service to carry on with that data instead of the new
database the install started.

1. Stop the Rradmon you ran by hand with Ctrl+C, and wait for it to exit, so
   everything it heard is written to the file. It is fine if a
   `rradmon.db-wal` file is left next to `rradmon.db`; it is copied with it.
2. If the database is on another machine, copy `rradmon.db` (and
   `rradmon.db-wal`, if there is one) to this one first, for example with
   `scp`.
3. Set the service's new database aside, copy yours in its place, and start
   the service again. Replace `/home/pi/rradmon` with the folder your
   database is in:

   ```
   sudo systemctl stop rradmon
   sudo mkdir -p /var/lib/rradmon/set-aside
   sudo sh -c 'mv /var/lib/rradmon/rradmon.db* /var/lib/rradmon/set-aside/'
   sudo cp /home/pi/rradmon/rradmon.db* /var/lib/rradmon/
   sudo chown -R rradmon /var/lib/rradmon
   sudo systemctl start rradmon
   ```

Your original files stay where they were: keep them as a backup until you
are happy, because a newer Rradmon upgrades a database when it opens it, and
an older version may not read it afterwards. The admin password is stored
in the database, so the one you set while installing is in the set-aside
copy; yours applies now (set it again with the command above if needed).
When all is well, delete `/var/lib/rradmon/set-aside`.

## Getting started

The examples use the defaults for the radio channel: 925.875 MHz, 250 kHz,
SF9, CR 4/5 (an AU915 network). Set yours with `-freq` and `-bw` (in Hz),
`-sf` and `-cr`, and give each observer the same channel.

Each way of running Rradmon below opens the web UI at http://localhost:8080
on the machine it runs on, and keeps its database in `rradmon.db` in the
current folder (`-db` to choose another). Press Ctrl+C to stop; run the same
command again to carry on with the same database. To run it as a service
instead, see [As a service on Linux](#as-a-service-on-linux-raspberry-pi-and-others),
which asks for the same choices.

### An RNode on this computer

Find the RNode's serial port:

```
rradmon ports
```

It is a `COM` port on Windows, `/dev/ttyUSB0` or `/dev/ttyACM0` on Linux, and
`/dev/cu.usbserial-…` or `/dev/cu.usbmodem…` on macOS. Then start Rradmon
with your network's radio settings:

```
rradmon run -port COM5 -freq 925875000 -bw 250000 -sf 9 -cr 5
```

Open http://localhost:8080 in a browser. Packets appear as they are heard.
To place your own receiver on the map, add `-lat` and `-lon`, or set its
position by hand in the UI.

An Rrobs board plugged in by USB works here too, in place of the RNode: it
answers like a receive-only RNode.

### Rrobs boards over Wi-Fi

Rrobs boards publish to MQTT. The simplest broker is Rradmon's built-in one.
Put a password for the observers in a file, say `observers.pass`, and start
Rradmon listening on your network:

```
rradmon run -mqtt-listen 0.0.0.0:1883 -mqtt-listen-user observers -mqtt-listen-pass-file observers.pass
```

(Add `-port` as well if this machine has its own RNode.) Then build and
flash Rrobs with [PlatformIO](https://platformio.org/), using the environment
for your board from the [Rrobs README](https://github.com/dkmr27/Rrobs#boards),
for example a Heltec V3:

```
git clone https://github.com/dkmr27/Rrobs
cd Rrobs
pio run -e heltec_v3_sx1262 -t upload --upload-port COM7
```

Set it up from a phone: with no Wi-Fi network set, the board opens a
network called `Rrobs-setup-XXXX`, with its password on the board's display
and serial console. Join it, and the settings page opens (or browse to
http://192.168.4.1). Choose your Wi-Fi network, set the broker to
`mqtt://<this machine's address>:1883` with user `observers` and the
password, and save and reboot. Or type the same on its serial console, at
115200 baud:

```
set wifi.ssid MyNetwork
set wifi.pass my wifi password
set mqtt.uri mqtt://192.168.1.10:1883
set mqtt.user observers
set mqtt.pass the observers password
set radio 925.875,250,9,5
reboot
```

The board shows up on the Observers tab within a minute. Its README covers
the supported boards, the settings, its own web page and the display.

### Rrnodemon beside rnsd

If rnsd already uses an RNode, Rrnodemon lets Rradmon hear through it
without another radio: it sits between rnsd and the RNode and passes
everything through. It needs Python 3 on the machine running rnsd (which has
pyserial already) and paho-mqtt.

With Rradmon on the same machine, its built-in broker needs no password when
it listens on `127.0.0.1` only:

```
rradmon run -mqtt-listen 127.0.0.1:1883
```

Then, on a Linux machine with systemd (Slackware works too):

```
git clone https://github.com/dkmr27/Rrnodemon
cd Rrnodemon
sudo ./install.sh
```

Press Enter at the MQTT user prompt (the built-in broker on `127.0.0.1` needs
no login). In `/etc/rrnodemon/rrnodemon.conf`, set the RNode's port and the
broker:

```ini
[rnode]
port = /dev/ttyACM0

[mqtt]
uri = mqtt://127.0.0.1:1883
```

Start it (`sudo systemctl start rrnodemon`), then in rnsd's config point the
RNode interface at Rrnodemon instead of the serial port, keeping its radio
settings, and restart rnsd:

```ini
  [[RNode]]
    type = RNodeInterface
    port = tcp://127.0.0.1
    ...
```

The observer appears as `rrnodemon-<host name>`. Rrnodemon reports whole
packets only: the RNode joins split packets before rnsd sees them, so the
halves are not reported. Its [README](https://github.com/dkmr27/Rrnodemon)
covers a Rradmon on another machine, the observer id and position, and
installing without the installer.

### `rradmon observe` on another machine

Any PC or Raspberry Pi with an RNode can be an observer: run Rradmon there
as `rradmon observe`, publishing to the broker your Rradmon server reads.
With the server's built-in broker from the Rrobs example above:

```
rradmon observe -port /dev/ttyUSB0 -id garden-pi -mqtt tcp://192.168.1.10:1883 -mqtt-user observers -mqtt-pass-file observers.pass
```

Or with a broker of your own, such as Mosquitto, and the server reading it
(and, if you like, its own RNode too):

```
rradmon run -mqtt tcp://192.168.1.10:1883 -mqtt-user rradmon -mqtt-pass-file broker.pass -port COM5
```

## More about MQTT

- Give each observer a stable, unique `-id`; it is how Rradmon tells them
  apart.
- Observers must use the same radio settings. Rradmon ignores observers on
  another network and logs a warning.
- Broker URLs can be `tcp://`, `ssl://`, `ws://` or `wss://`. Use `ssl://` or
  `wss://` for a broker beyond your own network; certificates are always
  verified.
- Put the broker password in a file (`-mqtt-pass-file`) or the
  `RRADMON_MQTT_PASSWORD` environment variable, never in the command line,
  where other users of the machine can see it.
- Observers send a channel report (noise floor and utilisation, averaged)
  once a minute. `-chan-interval 5m` sends one every 5 minutes instead
  (1m to 10m); `run` stores its own RNode's reports the same way.
- Update the Rradmon server before its observers: from 0.3.0, observers no
  longer repeat the radio settings in every frame (the topic carries them),
  and a 0.2.0 server drops such frames.
- `-mqtt-allow obs-a,obs-b` accepts only the listed observers.
- `-local <observer id>` makes an MQTT observer the "local" one shown on the
  Local tab, for a server that has no RNode of its own.

Topics are `rradmon/v1/<network>/<observer>/rx`, `…/chan` and `…/status`
(`-mqtt-prefix` changes `rradmon/v1`). With the observer id in the path, broker
access rules can limit each observer to its own topics. The message format is
in [docs/spec-v0.md](docs/spec-v0.md), section 5.

### Without a broker: the built-in one

`rradmon run` can be the broker itself. Observers then publish straight to
it, and nothing else needs installing:

```
rradmon run -mqtt-listen 127.0.0.1:1883
```

On `127.0.0.1` only programs on the same machine can connect, and no password
is needed: for example [Rrnodemon](https://github.com/dkmr27/Rrnodemon) next
to rnsd, or `rradmon observe` with `-mqtt tcp://127.0.0.1:1883`.

For observers on other machines (Rrobs boards, `rradmon observe` on a
Raspberry Pi), listen on the network and give them a user and password:

```
rradmon run -mqtt-listen 0.0.0.0:1883 -mqtt-listen-user observers -mqtt-listen-pass-file observers.pass
```

- Any address other than loopback needs `-mqtt-listen-user` and a password
  (`-mqtt-listen-pass-file`, or `RRADMON_MQTT_LISTEN_PASSWORD`); Rradmon
  refuses to start otherwise. `-mqtt-listen-open` allows it without one, for
  where a firewall already limits who can connect.
- Clients can publish only Rradmon's own topics (`<prefix>/<network>/<observer>/rx`,
  `chan` and `status`) and read only under the prefix. Observers go through
  the same checks and rate limits as through an external broker.
- The connection is plain MQTT, so the password crosses the network
  unencrypted: keep it to your own network, and use a broker with TLS
  (`ssl://`) beyond it.
- `-mqtt-listen` and `-mqtt` work together: Rradmon then takes observers from
  both.
- Up to 64 clients, 8 KB messages. The broker keeps nothing on disk; observers
  send their status again within a minute after a restart.

## Admin and settings

Anyone who can open the web UI can view it. Changes need the admin password:
the Settings tab, names and positions set by hand, deleting nodes and
observers, and removing stored payloads. Set the
password from the command line on the machine that runs Rradmon:

```
rradmon admin -db rradmon.db set-password
```

Then click Admin at the top right of the UI to log in. `clear-password`
turns admin off again.

Settings (Settings tab, admin only):

| Setting | Default |
|---|---|
| Keep receptions | 14 days |
| Keep announces | 60 days |
| Keep channel stats | 30 days |
| Keep hourly node stats | 30 days |
| Keep silent observers (removed once not heard and no receptions left) | 30 days |
| Dedupe window | 10 minutes |
| Dedupe window, announces | 4 hours (relays can hold announces for hours) |
| Store payloads | on (announces are always kept) |
| Local observer | none |

## Docker

A Docker image suits a server that reads MQTT observers, on a home server or
a VPS. It is built from the repository and runs on x86-64, ARM64 and 32-bit
ARM (Raspberry Pi):

```
docker build -t rradmon .
```

(Add `--build-arg VERSION=$(git describe --tags --always)` to stamp the
version.) The image is small (only the program and CA certificates), runs as a
non-root user, and keeps its database in the `/data` volume.

With Docker Compose, using the included [compose.yaml](compose.yaml):

1. Put the broker password in `secret/mqtt_password` and let the container
   read it: `sudo chown 65532 secret/mqtt_password` (65532 is the
   container's user).
2. Create a `.env` file next to `compose.yaml` with the broker address and
   user:
   ```
   RRADMON_MQTT_URL=tcp://192.168.1.10:1883
   RRADMON_MQTT_USER=rradmon
   ```
3. Start it and set the admin password:
   ```
   docker compose up -d
   docker compose exec rradmon rradmon admin set-password
   ```

The web UI is then at http://localhost:8080. To open it to your network, add
`RRADMON_WEB=8080` to `.env` (see Security first). `docker compose logs -f`
shows the log.

To read an RNode on the Docker host as well, create `compose.override.yaml`
next to `compose.yaml` (Compose reads it automatically; it is git-ignored):

```yaml
services:
  rradmon:
    devices: ["/dev/ttyACM0"]
    group_add: ["46"]
    environment:
      RRADMON_SERIAL: /dev/ttyACM0
```

Use your RNode's device. `group_add` is the device's group number, the
fourth column of `ls -ln /dev/ttyACM0` (46 or 20 on a Raspberry Pi);
without it the container's user cannot open the port. If the RNode is
unplugged, Rradmon stops and Docker restarts it; the device has to be
plugged in for the container to start.

Without Compose:

```
docker run -d --name rradmon --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -v rradmon-data:/data -v "$PWD/secret/mqtt_password:/run/secrets/mqtt_password:ro" \
  rradmon run -mqtt tcp://192.168.1.10:1883 -mqtt-user rradmon -mqtt-pass-file /run/secrets/mqtt_password -quiet
```

With an RNode, pass the device and its group, and add `-port`:

```
docker run ... --device /dev/ttyUSB0 --group-add "$(stat -c %g /dev/ttyUSB0)" \
  rradmon run -port /dev/ttyUSB0 ...
```

Notes:

- Inside the container Rradmon listens on all interfaces (`RRADMON_HTTP`
  is set to `0.0.0.0:8080`); the `-p` mapping on the host decides who can
  reach it. `-p 127.0.0.1:8080:8080` keeps it to the host.
- For the built-in broker in a container, listen on all of the container's
  interfaces and let the port mapping decide who reaches it:
  `-mqtt-listen 0.0.0.0:1883` with `-p 127.0.0.1:1883:1883` (this host only,
  add `-mqtt-listen-open`), or with `-p 1883:1883` and a user and password.
- The container has no time zone data, so its log is in UTC. The web UI
  shows times in your browser's time zone.
- To build for other platforms from one machine:
  `docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7,linux/arm/v6 -t rradmon .`

## Security

- The web UI listens on `127.0.0.1:8080`, so only this computer can reach it.
  To open it to your network, use for example `-http 0.0.0.0:8080`; Rradmon
  then warns that it is reachable.
- On a network, set an admin password first. Rradmon serves plain HTTP, so
  the password crosses the network unencrypted. Beyond a home network, put
  Rradmon behind a reverse proxy with HTTPS (Caddy, nginx).
- Admin sessions use an HttpOnly, SameSite=Strict cookie with a CSRF token,
  requests from other sites are refused, and logins are rate limited.
- Data from observers is treated as untrusted: lengths, ranges and text are
  checked and cleaned before they are stored or shown.
- The built-in MQTT broker (`-mqtt-listen`) is off unless asked for, and only
  listens beyond this computer with a password (or `-mqtt-listen-open`).

## Commands

| Command | What it does |
|---|---|
| `rradmon run` | Read an RNode and/or MQTT observers (from a broker, or its built-in one), store what they hear, serve the web UI |
| `rradmon serve` | Web UI for an existing database, no radio |
| `rradmon observe` | Read an RNode and publish to MQTT as an observer |
| `rradmon admin` | Set or clear the admin password |
| `rradmon ports` | List serial ports |
| `rradmon capture` | Save raw frames from an RNode to a file, for diagnosis |
| `rradmon decode` | Print the packets in a capture file |
| `rradmon import` | Store a capture file in the database |
| `rradmon version` | Print the version |

`rradmon <command> -h` lists a command's options.

## Build from source

With Go 1.23 or later:

```
go build ./cmd/rradmon
go test ./...
```

`go run ./tools/release` builds every platform into `dist/`, with archives
and a checksum file. No C compiler is needed, so any machine can build for
any platform.

## Licence

MIT. See [LICENSE](LICENSE).
