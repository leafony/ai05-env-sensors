#pragma once

#include <math.h>
#include <stdint.h>

// Tilt estimation from a 3-axis accelerometer at rest. No Arduino or I2C
// dependencies, so the same code runs in tests/host_test.cpp.
//
// The filtered acceleration is treated as the gravity vector. Angles follow
// the usual static tilt-sensing formulas (ST DT0058, NXP AN3461):
//   tilt_x  = atan2(gx, sqrt(gy^2 + gz^2))   X axis above the horizontal plane
//   tilt_y  = atan2(gy, sqrt(gx^2 + gz^2))   Y axis above the horizontal plane
//   incline = atan2(sqrt(gx^2 + gy^2), gz)   Z axis away from vertical, 0..180
enum class TiltState : uint8_t { Settling, Level, Tilted, Moving };

inline const char *tiltStateName(TiltState state) {
  switch (state) {
    case TiltState::Settling: return "settling";
    case TiltState::Level: return "level";
    case TiltState::Tilted: return "tilted";
    case TiltState::Moving: return "moving";
  }
  return "unknown";
}

struct TiltVector {
  float x;
  float y;
  float z;
};

struct TiltReading {
  TiltVector gravityG;  // Filtered, in the sensor frame (zero reference not applied).
  float tiltXDeg;
  float tiltYDeg;
  float inclineDeg;
  TiltState state;
};

class TiltEstimator {
 public:
  static constexpr uint16_t kOutputDataRateHz = 50;
  // First-order low-pass: time constant = 1 / (ODR * alpha) = 0.25 s.
  static constexpr float kFilterAlpha = 0.08f;
  // Wait 1 s after start: sensor turn-on samples plus filter convergence.
  static constexpr uint16_t kSettlingSamples = kOutputDataRateHz;
  // Gravity alone is 1 g. A larger error means the board is accelerating and
  // the angle is not trustworthy. The margin covers the typical +/-20 mg
  // zero-g offset on each axis.
  static constexpr float kMagnitudeToleranceG = 0.08f;
  // Raw sample vs. filtered value: catches quick rotation and vibration.
  static constexpr float kDeviationToleranceG = 0.05f;
  // Report "moving" until 1 s (four filter time constants) after motion stops.
  static constexpr uint16_t kMovingHoldSamples = kOutputDataRateHz;

  // Tilted at incline >= alarmDeg; back to level at <= alarmDeg - hysteresisDeg.
  bool configureAlarm(float alarmDeg, float hysteresisDeg) {
    if (!(alarmDeg > 0.0f) || !(alarmDeg < 180.0f) || !(hysteresisDeg >= 0.0f) ||
        !(hysteresisDeg < alarmDeg)) {
      return false;
    }
    alarmDeg_ = alarmDeg;
    hysteresisDeg_ = hysteresisDeg;
    return true;
  }

  float alarmDeg() const { return alarmDeg_; }
  float hysteresisDeg() const { return hysteresisDeg_; }

  void reset() {
    sampleCount_ = 0;
    movingHold_ = 0;
    tilted_ = false;
    hasZero_ = false;
    filtered_ = {0.0f, 0.0f, 0.0f};
    reading_ = {{0.0f, 0.0f, 0.0f}, 0.0f, 0.0f, 0.0f, TiltState::Settling};
  }

  // Call once per sensor sample (kOutputDataRateHz). Returns false and
  // ignores the sample if a value is not finite.
  bool addSample(float xG, float yG, float zG) {
    if (!isfinite(xG) || !isfinite(yG) || !isfinite(zG)) {
      return false;
    }
    const TiltVector raw = {xG, yG, zG};
    if (sampleCount_ == 0) {
      filtered_ = raw;
    } else {
      const TiltVector difference = subtract(raw, filtered_);
      const bool disturbed =
          length(difference) > kDeviationToleranceG ||
          fabsf(length(raw) - 1.0f) > kMagnitudeToleranceG;
      // Motion during the first second is covered by the settling period.
      if (disturbed && sampleCount_ >= kSettlingSamples) {
        movingHold_ = kMovingHoldSamples;
      } else if (movingHold_ > 0) {
        --movingHold_;
      }
      filtered_.x += kFilterAlpha * difference.x;
      filtered_.y += kFilterAlpha * difference.y;
      filtered_.z += kFilterAlpha * difference.z;
    }
    if (sampleCount_ < kSettlingSamples) {
      ++sampleCount_;
    }
    update();
    return true;
  }

  bool hasReading() const { return sampleCount_ > 0; }
  const TiltReading &reading() const { return reading_; }
  bool hasZero() const { return hasZero_; }
  const TiltVector &zeroReference() const { return zero_; }

  // Why setZero() would currently fail, or nullptr if it would succeed.
  const char *zeroRejection() const {
    if (sampleCount_ < kSettlingSamples) {
      return "settling";
    }
    if (movingHold_ > 0) {
      return "moving";
    }
    if (fabsf(length(filtered_) - 1.0f) > kMagnitudeToleranceG) {
      return "not_1g";
    }
    return nullptr;
  }

  // Make the current pose 0 degrees. The reference is kept in RAM only.
  bool setZero() {
    if (zeroRejection() != nullptr) {
      return false;
    }
    const float norm = length(filtered_);
    zero_ = {filtered_.x / norm, filtered_.y / norm, filtered_.z / norm};
    hasZero_ = true;
    tilted_ = false;
    update();
    return true;
  }

  void clearZero() {
    hasZero_ = false;
    tilted_ = false;
    if (sampleCount_ > 0) {
      update();
    }
  }

 private:
  static constexpr float kRadToDeg = 57.29578f;

  static TiltVector subtract(const TiltVector &a, const TiltVector &b) {
    return {a.x - b.x, a.y - b.y, a.z - b.z};
  }

  static float length(const TiltVector &v) {
    return sqrtf(v.x * v.x + v.y * v.y + v.z * v.z);
  }

  // The shortest rotation that takes unit vector u onto +Z, applied to v
  // (Rodrigues' formula with axis u x Z). With no rotation about the
  // vertical, the X/Y directions stay as close to the sensor axes as possible.
  static TiltVector rotateOntoZ(const TiltVector &u, const TiltVector &v) {
    const float cosine = u.z;
    if (cosine < -0.9999f) {
      // Reference pointing straight down: the axis is ambiguous, use X.
      return {v.x, -v.y, -v.z};
    }
    const float kx = u.y;
    const float ky = -u.x;
    const float f = (kx * v.x + ky * v.y) / (1.0f + cosine);
    return {v.x * cosine + ky * v.z + kx * f,
            v.y * cosine - kx * v.z + ky * f,
            v.z * cosine + kx * v.y - ky * v.x};
  }

  void update() {
    const TiltVector g = hasZero_ ? rotateOntoZ(zero_, filtered_) : filtered_;
    reading_.gravityG = filtered_;
    reading_.tiltXDeg = atan2f(g.x, sqrtf(g.y * g.y + g.z * g.z)) * kRadToDeg;
    reading_.tiltYDeg = atan2f(g.y, sqrtf(g.x * g.x + g.z * g.z)) * kRadToDeg;
    reading_.inclineDeg = atan2f(sqrtf(g.x * g.x + g.y * g.y), g.z) * kRadToDeg;

    if (sampleCount_ < kSettlingSamples) {
      reading_.state = TiltState::Settling;
      return;
    }
    if (movingHold_ > 0) {
      // Keep the previous level/tilted decision while the angle is unreliable.
      reading_.state = TiltState::Moving;
      return;
    }
    if (tilted_) {
      if (reading_.inclineDeg <= alarmDeg_ - hysteresisDeg_) {
        tilted_ = false;
      }
    } else if (reading_.inclineDeg >= alarmDeg_) {
      tilted_ = true;
    }
    reading_.state = tilted_ ? TiltState::Tilted : TiltState::Level;
  }

  float alarmDeg_ = 5.0f;
  float hysteresisDeg_ = 1.0f;
  uint16_t sampleCount_ = 0;
  uint16_t movingHold_ = 0;
  bool tilted_ = false;
  bool hasZero_ = false;
  TiltVector filtered_ = {0.0f, 0.0f, 0.0f};
  TiltVector zero_ = {0.0f, 0.0f, 1.0f};
  TiltReading reading_ = {{0.0f, 0.0f, 0.0f}, 0.0f, 0.0f, 0.0f, TiltState::Settling};
};
