# Direct Mac → ESP8266 audio meter

```text
Mac system audio → DeskNest Audio Meter → persistent WebSocket → ESP8266 → LEDs
```

This mode sends numeric RMS/peak measurements directly to the ESP at a target
50 Hz. Each reading travels over an existing connection, without waiting for
a separate HTTP response. The Pi is not in this data path. Audio recordings
are neither saved nor transmitted.

The ESP performs the same default 12 dB adaptive normalization as the Pi,
then applies the LED bar's 90% RMS / 10% peak blend and attack/release smoothing.
Its direct-mode floor is −60 dB and stale timeout is 1.5 seconds; settings are
in `esp8266/audio_bar/direct_meter.h`. The host check in `test/direct-meter.test.js`
compares its output with the Pi meter, including silence and timer rollover.

## Setup

From the project root on your Mac:

```sh
arduino-cli lib install WebSockets@2.7.2
npm run audio:setup -- --server ws://YOUR_ESP_IP:81 --configure-only
arduino-cli compile --fqbn esp8266:esp8266:nodemcuv2 esp8266/audio_bar
arduino-cli board list
arduino-cli upload --port YOUR_ESP8266_PORT --fqbn esp8266:esp8266:nodemcuv2 esp8266/audio_bar
npm run audio:build
open "$HOME/Applications/DeskNest Audio Meter.app"
```

The setup step privately provisions the same shared token in the Mac configuration
and the ESP's ignored `secrets.h` as `AUDIO_DIRECT_TOKEN`. It preserves existing
Wi-Fi settings and the legacy Pi URL. If setting up a new board, fill in Wi-Fi
credentials before compiling. Never commit `secrets.h`.

Find the ESP's address in your router's device list or the serial startup log.
A DHCP reservation keeps the address stable. On networks that support mDNS,
`ws://desknest-audio.local:81` also works. If that hostname fails to resolve,
use the board's IP address.

Choose **VU → Start / retry capture** and allow recording access when requested.
An updated ad-hoc-signed build may need approval again; see the
[permission troubleshooting guide](AUDIO_METER.md#permission-is-enabled-but-the-helper-still-asks).

## Transport and diagnostics

- WebSocket: `ws://YOUR_ESP_IP:81/audio-level`.
- Authentication: the shared token in the `X-DeskNest-Token` handshake header.
- Payload: `{"rms":0.01,"peak":0.03,"sourceActive":true}`.
- Diagnostics: `http://YOUR_ESP_IP/audio-level`.

```sh
curl http://YOUR_ESP_IP/audio-level
```

`transport: "direct-websocket"` confirms a connected direct sender.
`receivedPerSecond` is the ESP's measured incoming rate, not the configured
target. `receivedFrames`, `sampleAgeMs`, `level`, and `db` help check freshness
and sensitivity. The helper also shows the received rate in its VU menu.
Diagnostics describe the direct meter; without a direct sender they can be
unavailable even while legacy Pi polling is displaying levels.

## Changing the destination

Destination and rate changes do not need a rebuild once this helper is installed:

```sh
npm run audio:setup -- --server ws://YOUR_ESP_IP:81 --configure-only
```

Quit and reopen the helper to apply its configuration. `reportIntervalMs` in
`~/Library/Application Support/DeskNest/audio-meter.json` defaults to 20 ms.
One send runs at a time; it writes into the WebSocket rather than waiting for
an HTTP round trip. If disconnected, the helper reconnects with a short backoff.

The firmware retains Pi polling whenever no direct sender is connected. To use
that mode actively, configure the Mac destination as `http://YOUR_PI_IP:3000`;
the existing [Pi audio setup](AUDIO_METER.md) and shared ingestion token apply.
