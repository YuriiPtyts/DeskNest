#pragma once
#include <cmath>
#include <stdint.h>

// Match the Pi's adaptive meter while keeping the direct path independent of it.
class DirectAudioMeter {
 public:
  bool update(float rms, float peak, bool active, uint32_t now) {
    if (!std::isfinite(rms) || !std::isfinite(peak) || rms < 0 || rms > 1 || peak < rms || peak > 1) return false;
    const float db = decibels(rms);
    if (!active || db <= FLOOR_DB) centered = false;
    else if (!centered || static_cast<uint32_t>(now - receivedAt) >= STALE_MS) {
      center = db;
      centered = true;
    } else {
      const float blend = 1 - std::exp(-static_cast<float>(static_cast<uint32_t>(now - receivedAt)) / 2000.0f);
      center += (db - center) * blend;
    }
    lastRms = rms;
    lastPeak = peak;
    sourceActive = active;
    receivedAt = now;
    received = true;
    return true;
  }

  bool available(uint32_t now) const { return received && sourceActive && static_cast<uint32_t>(now - receivedAt) < STALE_MS; }
  uint32_t age(uint32_t now) const { return now - receivedAt; }
  float level(uint32_t now) const { return available(now) ? normalize(decibels(lastRms)) : 0; }
  float peakLevel(uint32_t now) const { return available(now) ? normalize(decibels(lastPeak)) : 0; }
  float db(uint32_t now) const { return available(now) ? decibels(lastRms) : FLOOR_DB; }
  float rangeCeiling() const { return centered ? std::fmin(0.0f, std::fmax(FLOOR_DB + RANGE_DB, center + RANGE_DB / 2)) : 0; }
  float rangeFloor() const { return centered ? rangeCeiling() - RANGE_DB : FLOOR_DB; }

 private:
  static constexpr float FLOOR_DB = -60;
  static constexpr float RANGE_DB = 12;
  static constexpr uint32_t STALE_MS = 1500;
  float center = 0, lastRms = 0, lastPeak = 0;
  uint32_t receivedAt = 0;
  bool centered = false, received = false, sourceActive = false;
  static float decibels(float amplitude) { return amplitude > 0 ? std::fmax(FLOOR_DB, 20 * std::log10(amplitude)) : FLOOR_DB; }
  float normalize(float db) const { return std::fmax(0.0f, std::fmin(1.0f, (db - rangeFloor()) / (rangeCeiling() - rangeFloor()))); }
};
