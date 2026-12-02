# Live Mac audio → ESP8266 LED bar

For the lowest-latency path, use the **[direct WebSocket setup](DIRECT_AUDIO.md)**:
Mac → ESP8266, with a persistent connection and ESP-side adaptive processing.
The Pi relay described below remains supported.

```text
Mac system audio
      ↓ ScreenCaptureKit, captured locally
DeskNest Audio Meter.app → RMS/peak numbers only
      ↓ authenticated POST /audio-level, up to 50 times/second
Node.js on the Pi → in-memory level + stale detection
      ↑ GET /audio-level, up to 50 times/second
ESP8266 → green bottom → yellow middle → red top
```

The Pi receives no PCM/audio recordings, performs no AI calls for this feature,
and does not write readings to SQLite. The ESP8266 decides which pixels to light.

## 1. Optional Pi relay

The existing Express server exposes:

- **GET `/audio-level`**: current meter JSON for the ESP8266, with no caching.
- **POST `/audio-level`**: accepts RMS/peak measurements from the Mac helper.
  Requires `Authorization: Bearer AUDIO_INGEST_TOKEN`.

Example response:

```json
{
  "available": true,
  "level": 0.5,
  "peakLevel": 1,
  "rms": 0.1,
  "peak": 0.5,
  "db": -20,
  "sampleAgeMs": 42,
  "sequence": 123,
  "floorDb": -60,
  "ceilingDb": 0,
  "responseExponent": 0.65,
  "adaptive": true,
  "rangeFloorDb": -26,
  "rangeCeilingDb": -14
}
```

`level` is the RMS level from 0 to 1 within the current display range.
`db` is the original digital dBFS measurement,
not a microphone measurement of room sound pressure. The peak value is also
used by the LED bar to emphasize transients. Silence produces zero bar height. Missing,
inactive, or older-than-two-second samples produce `available: false` and zero
levels, so a disconnected Mac cannot leave the strip showing an old loud sound.

Server `.env` defaults:

```dotenv
AUDIO_INGEST_TOKEN=YOUR_RANDOM_SHARED_AUDIO_TOKEN
AUDIO_FLOOR_DB=-60
AUDIO_CEILING_DB=0
AUDIO_ADAPTIVE=true
AUDIO_ADAPTIVE_RANGE_DB=12
AUDIO_RESPONSE_EXPONENT=0.65
```

The default adaptive mode uses a **12 dB display window** around a slowly
moving average (two-second time constant). A 1 dB change moves roughly 8% of
the bar, at either −40 dB or −10 dB. The average follows sustained volume
changes rather than chasing each beat. Constant audio stays constant; the
meter does not invent movement. Silence, inactive capture, or stale data clear
the bar, and a fresh capture starts with a fresh range.

- `AUDIO_ADAPTIVE_RANGE_DB`: reduce to 8 for stronger movement; increase to 18
  for a calmer bar. `rangeFloorDb` and `rangeCeilingDb` expose the active window.
- `AUDIO_FLOOR_DB` / `AUDIO_CEILING_DB`: global limits for the display range.
  Signals at or below the floor remain dark.
- `AUDIO_ADAPTIVE=false`: use a fixed dB scale instead. Only in this mode,
  `AUDIO_RESPONSE_EXPONENT` below 1 lifts quieter signals; 1 gives a linear
  dB scale. With the example fixed settings, −40 dB maps to about 49%.

Restart DeskNest after changing its configuration. The LED bar represents
relative dynamics in adaptive mode; use `db` for the actual measured loudness.

## 2. Mac capture helper

Requires macOS 13+ and Apple's command-line developer tools. The Swift helper
uses ScreenCaptureKit to receive system audio. It registers only an audio output;
no screen frames or microphone input are sent to the application.

From the Mac project root:

```sh
npm run audio:setup -- \
  --server http://YOUR_PI_IP:3000 \
  --pi YOUR_PI_USER@YOUR_PI_IP \
  --identity "$HOME/.ssh/desknest_sync" \
  --pi-project /absolute/path/to/DeskNest \
  --login --launch
```

Replace the user, address, identity, and project path with your server's values.
The SSH options are optional if you configure the shared audio token yourself.
The script generates/reuses the token, writes only that token to the Pi's
`.env`, builds and ad-hoc-signs the app, installs it under `~/Applications`,
and stores private Mac settings at:

```text
~/Library/Application Support/DeskNest/audio-meter.json
```

`--login` installs a LaunchAgent for future logins; `--launch` opens the app now.
The helper appears in the **menu bar** as `VU`. Its menu has Start/retry, Stop,
recording permissions, configuration, and Quit actions. Restart the Pi server
after the token is configured.

### Recording permission

Allow **DeskNest Audio Meter** in **System Settings → Privacy & Security →
Screen & System Audio Recording**. The wording depends on macOS version.
On first use, select **VU → Start / retry capture** to request access. Automatic
launch does not repeatedly show a permission prompt when access is missing.
If asked to quit/reopen the app, do so. Otherwise use Start/retry capture after
granting permission. Then play music or another app's audio.

The VU menu-bar label shows a live dB reading. `VU offline` means the Pi is not
reachable. `VU HTTP 401` indicates mismatched tokens; 404 usually means the Pi
is running an older server without the audio endpoint. Capture may need a retry
after the Mac sleeps or recording permission changes.

The helper targets one report every 20 ms by default (up to 50 per second).
Change `reportIntervalMs` in its private configuration (20–500 ms), then quit
and reopen the app to apply it. Reporting continues while the menu is open.
If a tick falls between audio callbacks it repeats the latest measurement;
no audio callbacks for 0.5 seconds marks capture inactive and clears the level.
Changing this interval or server sensitivity does not require rebuilding.

#### Permission is enabled but the helper still asks

An ad-hoc-signed local build is identified by its exact binary signature.
Rebuilding can leave an older signature in macOS's permission record, even
when Settings shows the app as enabled. Quit the helper, then reset only its
screen/audio-capture permission and reopen the installed copy:

```sh
tccutil reset ScreenCapture com.desknest.audio-meter
open "$HOME/Applications/DeskNest Audio Meter.app"
```

Choose **VU → Start / retry capture**, allow access once, and quit/reopen if
macOS requests it. Other applications' recording permissions are unaffected.
The installer stops the running helper and replaces its bundle with fresh
files, rather than overwriting a running signed executable.

If you have a code-signing certificate, set `DESKNEST_CODESIGN_IDENTITY` when
building to use a consistent signing identity across updates:

```sh
DESKNEST_CODESIGN_IDENTITY="YOUR_CODE_SIGNING_IDENTITY" npm run audio:build
```

Build without configuring credentials:

```sh
npm run audio:build
```

The build uses `~/Library/Caches/DeskNestAudioMeter`, outside Documents/iCloud,
to avoid macOS resource metadata breaking code signing.

## 3. ESP8266 firmware

Sketch: `esp8266/audio_bar/audio_bar.ino`. The default board is a **NodeMCU 1.0**.

Edit these fields near the top of the sketch:

```cpp
constexpr uint16_t LED_COUNT = 50; // SET YOUR COUNT HERE
constexpr uint8_t LED_PIN = 2;     // GPIO2 = NodeMCU D4
constexpr uint8_t BRIGHTNESS = 64; // 0..255
constexpr bool REVERSE_STRIP = false;
constexpr neoPixelType PIXEL_TYPE = NEO_GRB + NEO_KHZ800;
```

- `LED_COUNT` counts **addressable pixels/groups**. Many 12 V WS2811 strips
  drive three physical LEDs per IC, so 90 physical LEDs can mean 30 pixels.
- `REVERSE_STRIP=true` reverses physical addressing if DIN is at the top.
- For an RGB strip with swapped red/green, try `NEO_RGB` instead of `NEO_GRB`.
- For SK6812 **RGBW**, use `NEO_GRBW` (the white channel stays off).
- For an older 400 kHz WS2811 strip, use `NEO_KHZ400`.

Copy `secrets.example.h` to `secrets.h`, then set:

```cpp
const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* AUDIO_SERVER_URL = "http://YOUR_PI_IP:3000/audio-level";
```

The Mac setup script creates this file from existing ESP32 Wi-Fi settings when
possible, without overwriting an existing ESP8266 secrets file. Verify the
values before flashing. It is excluded from Git.

### Wiring

| Connection | Destination |
| --- | --- |
| NodeMCU D4 / GPIO2 | Strip DIN, ideally through a 74AHCT125 level shifter and ~330 Ω series resistor |
| ESP8266 GND | Strip GND and power-supply negative |
| Strip V+ | External supply matching the strip's rated voltage |
| ESP8266 power | USB / an appropriate regulated board supply |

WS2811 strips are often 12 V; SK6812 strips are often 5 V. Use the strip's
actual rating. Never put 12 V on the ESP8266 or power the strip from its 3.3 V
pin. Wire DIN at the bottom for the default green-to-red direction, or enable
`REVERSE_STRIP`. Use a supply rated for the strip length and selected brightness.

### Compile and flash

```sh
arduino-cli core update-index --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core install esp8266:esp8266 --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli lib install "Adafruit NeoPixel" ArduinoJson WebSockets@2.7.2
arduino-cli compile --fqbn esp8266:esp8266:nodemcuv2 esp8266/audio_bar
arduino-cli board list
arduino-cli upload --port YOUR_ESP8266_PORT --fqbn esp8266:esp8266:nodemcuv2 esp8266/audio_bar
```

Select the ESP8266 port, rather than the existing ESP32 display. The sketch
uses ArduinoJson 7. Open Serial Monitor at **115200 baud** to see levels and
HTTP errors. The strip combines 90% RMS with 10% peak level, targets a GET
every 20 ms, and redraws every 20 ms. Its 10 ms attack and 40 ms release make beats jump
quickly and fall between hits. Adjust `PEAK_WEIGHT`, `ATTACK_MS`, and
`RELEASE_MS` near the top of the sketch to tune that motion. It fades out on
server errors, stale input, or Wi-Fi loss. Actual report/poll rates also depend
on network latency. Polling is scheduled start-to-start so the request duration
does not add an extra delay after every response. Only one request runs at a time.
The Mac and ESP8266 both target 50 Hz. Some GET responses can still repeat the
latest measurement because capture, posting, and polling run independently.
The helper permits only one POST in flight, so its effective rate also depends
on the server's response time.

## Files

- `app/audio.js`: validation, normalization, authentication, live sample state.
- `app/server.js`: JSON HTTP endpoints.
- `macos/audio-meter/AudioMeter.swift`: native capture and level publishing.
- `scripts/build-audio-meter.mjs`: build/sign/install the Mac app.
- `scripts/setup-audio-meter.mjs`: private configuration and optional SSH token setup.
- `esp8266/audio_bar/`: polling firmware and configurable strip parameters.
- `esp8266/audio_bar/direct_meter.h`: direct-stream validation and adaptive normalization.
