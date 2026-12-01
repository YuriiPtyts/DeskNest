#pragma once
#include <stdint.h>

// Unsigned elapsed times keep the schedule valid across millis() rollover.
class RabbitAnimation {
 public:
  static constexpr uint32_t INTERVAL_MS = 30000;
  static constexpr uint32_t DURATION_MS = 5000;
  static constexpr uint32_t SEQUENCE_DURATION_MS = DURATION_MS * 2;
  static constexpr uint32_t FRAME_MS = 100;

  void begin(uint32_t now) {
    lastStartedAt = now;
    active = false;
  }

  void update(uint32_t now) {
    if (active) {
      if (static_cast<uint32_t>(now - lastStartedAt) >= SEQUENCE_DURATION_MS) active = false;
    } else if (static_cast<uint32_t>(now - lastStartedAt) >= INTERVAL_MS) {
      lastStartedAt = now;
      active = true;
    }
  }

  bool isActive() const { return active; }
  uint32_t elapsed(uint32_t now) const { return now - lastStartedAt; }

 private:
  uint32_t lastStartedAt = 0;
  bool active = false;
};
