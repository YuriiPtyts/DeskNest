# ESP32 rabbit interlude

![Ten-second rabbit animation sequence](rabbit-preview.gif)

The OLED first shows a pixel-art rabbit based on the supplied raised-finger pose.
The head bobs, the ear/finger moves subtly, and the eye blinks. Immediately after
five seconds, the rabbit holds a cabbage, lifts its leaves to its mouth, and
chews for another five seconds. The GIF previews this ten-second sequence;
the actual device shows its calendar between sequences.

![Five-second cabbage-eating animation](rabbit-cabbage-preview.gif)

- First animation: about 30 seconds after setup.
- Duration: five seconds per animation, ten seconds total, with no gap.
- Start-to-start interval: 30 seconds, leaving about 20 seconds of calendar UI.
- Frame rate: ten frames/second; twelve stored 64×56 one-bit sprites per animation.
- After both animations, the calendar immediately reappears and title-page
  timing resumes. The countdown is recalculated from the current clock.

The schedule uses `millis()` and unsigned elapsed times, not blocking delays.
HTTP fetches are postponed while either animation is on screen
and resume afterward. A network call already in progress can delay the start,
but once visible the sequence runs for its full ten seconds without polling.

## Files and settings

- `esp32/calendar_display/rabbit_animation.h`: interval, duration, and state.
- `esp32/calendar_display/rabbit_frames.h`: generated flash-resident bitmaps.
- `drawRabbitAnimation()` in the sketch: animation selection, placement, bobbing,
  and frame drawing.
- `scripts/generate-rabbit-animation.py`: sprite and preview generation.

Change `INTERVAL_MS`, per-animation `DURATION_MS`, or `FRAME_MS` in
`rabbit_animation.h` to adjust timing. `SEQUENCE_DURATION_MS` is twice the
per-animation duration. To regenerate graphics, install Pillow in your development
Python environment and run:

```sh
python3 scripts/generate-rabbit-animation.py
```

Pre-generated frames are included, so Pillow is not needed to compile or run
the ESP32 firmware.

## Flash the ESP32

From the project root on your Mac:

```sh
arduino-cli compile --fqbn esp32:esp32:esp32 esp32/calendar_display
arduino-cli board list
arduino-cli upload --port YOUR_ESP32_PORT --fqbn esp32:esp32:esp32 esp32/calendar_display
```

Use the ESP32 calendar-display board's port, rather than the ESP8266 LED-bar
board. Existing Wi-Fi and server settings remain in the local `secrets.h`.
