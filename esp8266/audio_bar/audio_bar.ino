#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <ESP8266WebServer.h>
#include <ESP8266mDNS.h>
#include <WebSocketsServer.h>
#include <ArduinoJson.h>
#include <Adafruit_NeoPixel.h>
#include <math.h>
#include "direct_meter.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif

#ifndef AUDIO_DIRECT_TOKEN
#define AUDIO_DIRECT_TOKEN ""
#endif

// EDIT THIS: number of addressable pixels/groups, not necessarily physical LEDs.
constexpr uint16_t LED_COUNT = 50;
constexpr uint8_t LED_PIN = 2; // GPIO2 = D4 on a NodeMCU / D1 mini.
constexpr uint8_t BRIGHTNESS = 64; // 0..255; start modestly.
constexpr bool REVERSE_STRIP = false; // True if DIN is at the physical top.

// WS2811 / SK6812 RGB: try NEO_RGB if red/green colors are swapped.
// SK6812 RGBW: change NEO_GRB to NEO_GRBW (white is kept off).
constexpr neoPixelType PIXEL_TYPE = NEO_GRB + NEO_KHZ800;
constexpr unsigned long POLL_INTERVAL_MS = 20; // Up to 50 GET requests per second.
constexpr unsigned long FRAME_INTERVAL_MS = 20;
constexpr unsigned long LOCAL_STALE_MS = 1500;
constexpr float PEAK_WEIGHT = 0.10f;
constexpr float ATTACK_MS = 10.0f;
constexpr float RELEASE_MS = 40.0f;
static_assert(LED_COUNT > 0, "Set LED_COUNT to your strip's pixel count.");

Adafruit_NeoPixel strip(LED_COUNT, LED_PIN, PIXEL_TYPE);
WiFiClient client;
HTTPClient http;
float targetLevel = 0;
float displayedLevel = 0;
unsigned long lastPoll = 0;
unsigned long lastFrame = 0;
unsigned long lastValidResponse = 0;
unsigned long lastLog = 0;
bool receivedData = false;
ESP8266WebServer diagnostics(80);
WebSocketsServer directSocket(81);
DirectAudioMeter directMeter;
uint32_t directFrames = 0, rateFrames = 0, rateStartedAt = 0, lastTelemetry = 0;
float directRate = 0;
bool mdnsReady = false;
const char* directHeaders[] = {"X-DeskNest-Token"};

String directSnapshot() {
  const uint32_t now = millis();
  JsonDocument data;
  data["transport"] = directSocket.connectedClients() ? "direct-websocket" : "pi-polling";
  data["available"] = directMeter.available(now);
  data["level"] = directMeter.level(now);
  data["peakLevel"] = directMeter.peakLevel(now);
  data["db"] = directMeter.db(now);
  data["receivedFrames"] = directFrames;
  data["receivedPerSecond"] = directRate;
  data["rangeFloorDb"] = directMeter.rangeFloor();
  data["rangeCeilingDb"] = directMeter.rangeCeiling();
  if (directFrames) data["sampleAgeMs"] = directMeter.age(now);
  else data["sampleAgeMs"] = nullptr;
  String json;
  serializeJson(data, json);
  return json;
}

void handleDirectAudio(uint8_t client, WStype_t type, uint8_t* payload, size_t length) {
  if (type == WStype_CONNECTED) {
    if (!strlen(AUDIO_DIRECT_TOKEN) || String(reinterpret_cast<char*>(payload)) != "/audio-level") directSocket.disconnect(client);
    return;
  }
  if (type != WStype_TEXT && type != WStype_BIN) return;
  if (!length || length > 512) return;
  JsonDocument data;
  if (deserializeJson(data, payload, length) || !data["rms"].is<double>() ||
      !data["peak"].is<double>() || !data["sourceActive"].is<bool>()) return;
  const uint32_t now = millis();
  if (!directMeter.update(data["rms"].as<float>(), data["peak"].as<float>(), data["sourceActive"].as<bool>(), now)) return;
  if (!directFrames) rateStartedAt = now;
  directFrames++;
  lastValidResponse = now;
  receivedData = true;
}

void pollAudioLevel() {
  if (WiFi.status() != WL_CONNECTED) {
    targetLevel = 0;
    return;
  }
  http.setTimeout(250);
  http.setReuse(true);
  if (!http.begin(client, AUDIO_SERVER_URL)) {
    targetLevel = 0;
    return;
  }
  const int status = http.GET();
  if (status != HTTP_CODE_OK) {
    targetLevel = 0;
    http.end();
    if (millis() - lastLog >= 1000UL) {
      Serial.printf("Audio server unavailable: HTTP %d\n", status);
      lastLog = millis();
    }
    return;
  }

  JsonDocument data;
  const DeserializationError error = deserializeJson(data, http.getString());
  http.end();
  if (error || !data["available"].is<bool>() || !data["level"].is<double>() ||
      !data["peakLevel"].is<double>()) {
    targetLevel = 0;
    return;
  }
  const float level = data["level"].as<float>();
  const float peak = data["peakLevel"].as<float>();
  if (!isfinite(level) || level < 0 || level > 1 ||
      !isfinite(peak) || peak < level || peak > 1) {
    targetLevel = 0;
    return;
  }
  targetLevel = data["available"].as<bool>()
    ? level * (1.0f - PEAK_WEIGHT) + peak * PEAK_WEIGHT : 0;
  receivedData = true;
  lastValidResponse = millis();
  if (millis() - lastLog >= 1000UL) {
    Serial.printf("Level: %.2f, available: %s\n", targetLevel,
                  data["available"].as<bool>() ? "yes" : "no");
    lastLog = millis();
  }
}

void drawAudioBar(unsigned long elapsedMs) {
  // Short attack/release let the bar jump with beats and fall between them.
  const float responseMs = targetLevel > displayedLevel ? ATTACK_MS : RELEASE_MS;
  const float blend = 1.0f - expf(-static_cast<float>(elapsedMs) / responseMs);
  displayedLevel += (targetLevel - displayedLevel) * blend;
  if (displayedLevel < 0.001f) displayedLevel = 0;
  const uint16_t lit = min(LED_COUNT, static_cast<uint16_t>(ceilf(displayedLevel * LED_COUNT)));

  for (uint16_t logical = 0; logical < LED_COUNT; logical++) {
    const uint16_t physical = REVERSE_STRIP ? LED_COUNT - 1 - logical : logical;
    if (logical >= lit) {
      strip.setPixelColor(physical, 0);
      continue;
    }
    const float height = static_cast<float>(logical) / (LED_COUNT > 1 ? LED_COUNT - 1 : 1);
    const uint8_t red = static_cast<uint8_t>(255 * min(1.0f, height * 2));
    const uint8_t green = static_cast<uint8_t>(255 * min(1.0f, (1.0f - height) * 2));
    strip.setPixelColor(physical, strip.Color(red, green, 0));
  }
  strip.show();
}

void setup() {
  Serial.begin(115200);
  strip.begin();
  strip.setBrightness(BRIGHTNESS);
  strip.clear();
  strip.show();
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setSleepMode(WIFI_NONE_SLEEP);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  client.setNoDelay(true);
  directSocket.begin();
  directSocket.onValidateHttpHeader([](String name, String value) {
    return !name.equalsIgnoreCase("X-DeskNest-Token") || (strlen(AUDIO_DIRECT_TOKEN) && value == AUDIO_DIRECT_TOKEN);
  }, directHeaders, 1);
  directSocket.onEvent(handleDirectAudio);
  directSocket.enableHeartbeat(15000, 3000, 2);
  diagnostics.on("/audio-level", HTTP_GET, []() {
    diagnostics.sendHeader("Cache-Control", "no-store");
    diagnostics.send(200, "application/json", directSnapshot());
  });
  diagnostics.begin();
  lastPoll = millis() - POLL_INTERVAL_MS;
}

void loop() {
  directSocket.loop();
  diagnostics.handleClient();
  const unsigned long now = millis();
  const bool direct = directSocket.connectedClients() > 0;
  if (WiFi.status() == WL_CONNECTED && !mdnsReady) {
    mdnsReady = MDNS.begin("desknest-audio");
    if (mdnsReady) {
      MDNS.addService("http", "tcp", 80);
      MDNS.addService("ws", "tcp", 81);
      Serial.printf("Direct audio: ws://%s:81/audio-level (desknest-audio.local)\n", WiFi.localIP().toString().c_str());
    }
  }
  if (mdnsReady) MDNS.update();
  if (WiFi.status() != WL_CONNECTED) mdnsReady = false;
  if (direct) {
    targetLevel = directMeter.level(now) * (1.0f - PEAK_WEIGHT) + directMeter.peakLevel(now) * PEAK_WEIGHT;
  } else if (now - lastPoll >= POLL_INTERVAL_MS) {
    lastPoll = now;
    pollAudioLevel();
  }
  if (directFrames && now - rateStartedAt >= 1000UL) {
    directRate = (directFrames - rateFrames) * 1000.0f / (now - rateStartedAt);
    rateFrames = directFrames;
    rateStartedAt = now;
  }
  if (direct && now - lastTelemetry >= 1000UL) {
    String snapshot = directSnapshot();
    directSocket.broadcastTXT(snapshot);
    lastTelemetry = now;
  }
  if (WiFi.status() != WL_CONNECTED || !receivedData || millis() - lastValidResponse >= LOCAL_STALE_MS) {
    targetLevel = 0;
  }
  if (millis() - lastFrame >= FRAME_INTERVAL_MS) {
    const unsigned long elapsed = millis() - lastFrame;
    drawAudioBar(elapsed);
    lastFrame = millis();
  }
  delay(1);
}
