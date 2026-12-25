#include <cmath>
#include <cstring>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

#include "Lis2dw12Tilt.h"
#include "TiltEstimator.h"

namespace {
constexpr float kPi = 3.14159265f;

void require(bool condition, const char *message) {
  if (!condition) {
    throw std::runtime_error(message);
  }
}

void requireNear(float actual, float expected, float tolerance, const char *message) {
  if (!(std::fabs(actual - expected) <= tolerance)) {
    throw std::runtime_error(std::string(message) + ": expected " +
                             std::to_string(expected) + ", got " +
                             std::to_string(actual));
  }
}

// Gravity seen by a board whose Z axis is tilted `inclineDeg` from vertical,
// toward the horizontal direction `headingDeg` (0 = +X, 90 = +Y).
TiltVector gravityAt(float inclineDeg, float headingDeg) {
  const float incline = inclineDeg * kPi / 180.0f;
  const float heading = headingDeg * kPi / 180.0f;
  return {std::sin(incline) * std::cos(heading),
          std::sin(incline) * std::sin(heading), std::cos(incline)};
}

void feed(TiltEstimator &estimator, const TiltVector &g, int samples) {
  for (int i = 0; i < samples; ++i) {
    require(estimator.addSample(g.x, g.y, g.z), "finite sample must be accepted");
  }
}

// Move slowly enough that the estimator must not report "moving".
void rampTo(TiltEstimator &estimator, const TiltVector &from, const TiltVector &to,
            int samples) {
  for (int i = 1; i <= samples; ++i) {
    const float t = static_cast<float>(i) / samples;
    TiltVector g = {from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t,
                    from.z + (to.z - from.z) * t};
    const float norm = std::sqrt(g.x * g.x + g.y * g.y + g.z * g.z);
    estimator.addSample(g.x / norm, g.y / norm, g.z / norm);
    require(estimator.reading().state != TiltState::Moving,
            "a slow tilt must not be reported as moving");
  }
  feed(estimator, to, 100);
}

TiltEstimator settledAt(const TiltVector &g) {
  TiltEstimator estimator;
  estimator.reset();
  feed(estimator, g, TiltEstimator::kSettlingSamples);
  return estimator;
}

void flatBoardReadsZero() {
  TiltEstimator estimator;
  estimator.reset();
  require(!estimator.hasReading(), "no reading before the first sample");
  estimator.addSample(0.0f, 0.0f, 1.0f);
  require(estimator.hasReading(), "reading after the first sample");
  require(estimator.reading().state == TiltState::Settling, "starts in settling");
  feed(estimator, {0.0f, 0.0f, 1.0f}, TiltEstimator::kSettlingSamples - 2);
  require(estimator.reading().state == TiltState::Settling, "still settling at 49");
  estimator.addSample(0.0f, 0.0f, 1.0f);
  const TiltReading &reading = estimator.reading();
  require(reading.state == TiltState::Level, "level after settling");
  requireNear(reading.tiltXDeg, 0.0f, 0.001f, "tilt x");
  requireNear(reading.tiltYDeg, 0.0f, 0.001f, "tilt y");
  requireNear(reading.inclineDeg, 0.0f, 0.001f, "incline");
}

void anglesFollowTheFormulas() {
  // +X side raised by 30 degrees.
  TiltEstimator xUp = settledAt(gravityAt(30.0f, 0.0f));
  requireNear(xUp.reading().tiltXDeg, 30.0f, 0.01f, "x up: tilt x");
  requireNear(xUp.reading().tiltYDeg, 0.0f, 0.01f, "x up: tilt y");
  requireNear(xUp.reading().inclineDeg, 30.0f, 0.01f, "x up: incline");
  require(xUp.reading().state == TiltState::Tilted, "30 degrees is tilted");

  // -Y side raised by 10 degrees.
  TiltEstimator yDown = settledAt(gravityAt(10.0f, 270.0f));
  requireNear(yDown.reading().tiltXDeg, 0.0f, 0.01f, "y down: tilt x");
  requireNear(yDown.reading().tiltYDeg, -10.0f, 0.01f, "y down: tilt y");
  requireNear(yDown.reading().inclineDeg, 10.0f, 0.01f, "y down: incline");

  // Diagonal: both axes rise, each by less than the incline.
  TiltEstimator diagonal = settledAt(gravityAt(20.0f, 45.0f));
  const float expected = std::asin(std::sin(20.0f * kPi / 180.0f) / std::sqrt(2.0f)) *
                         180.0f / kPi;
  requireNear(diagonal.reading().tiltXDeg, expected, 0.01f, "diagonal: tilt x");
  requireNear(diagonal.reading().tiltYDeg, expected, 0.01f, "diagonal: tilt y");
  requireNear(diagonal.reading().inclineDeg, 20.0f, 0.01f, "diagonal: incline");

  // On its side and upside down: no division by zero, incline up to 180.
  TiltEstimator onSide = settledAt({1.0f, 0.0f, 0.0f});
  requireNear(onSide.reading().tiltXDeg, 90.0f, 0.01f, "on side: tilt x");
  requireNear(onSide.reading().inclineDeg, 90.0f, 0.01f, "on side: incline");
  TiltEstimator upsideDown = settledAt({0.0f, 0.0f, -1.0f});
  requireNear(upsideDown.reading().inclineDeg, 180.0f, 0.01f, "upside down: incline");
  requireNear(upsideDown.reading().tiltXDeg, 0.0f, 0.01f, "upside down: tilt x");
}

void filterSmoothsNoise() {
  TiltEstimator estimator = settledAt({0.0f, 0.0f, 1.0f});
  // +/-10 mg alternating noise on X is 0.57 degrees unfiltered.
  float worst = 0.0f;
  for (int i = 0; i < 200; ++i) {
    estimator.addSample(i % 2 ? 0.010f : -0.010f, 0.0f, 1.0f);
    worst = std::fmax(worst, std::fabs(estimator.reading().tiltXDeg));
    require(estimator.reading().state == TiltState::Level, "small noise is not motion");
  }
  require(worst < 0.06f, "alternating noise must be attenuated about tenfold");

  // A step settles to within 2 % after one second (four time constants).
  const TiltVector target = gravityAt(2.0f, 0.0f);
  feed(estimator, target, 50);
  requireNear(estimator.reading().tiltXDeg, 2.0f, 0.04f, "step response after 1 s");
}

void alarmUsesHysteresis() {
  const TiltVector flat = {0.0f, 0.0f, 1.0f};
  TiltEstimator estimator = settledAt(flat);
  require(estimator.configureAlarm(5.0f, 1.0f), "valid alarm settings");

  rampTo(estimator, flat, gravityAt(4.8f, 0.0f), 200);
  require(estimator.reading().state == TiltState::Level, "4.8 is below the alarm");
  rampTo(estimator, gravityAt(4.8f, 0.0f), gravityAt(5.2f, 0.0f), 50);
  require(estimator.reading().state == TiltState::Tilted, "5.2 raises the alarm");
  rampTo(estimator, gravityAt(5.2f, 0.0f), gravityAt(4.5f, 0.0f), 50);
  require(estimator.reading().state == TiltState::Tilted, "4.5 is inside the hysteresis");
  rampTo(estimator, gravityAt(4.5f, 0.0f), gravityAt(3.8f, 0.0f), 50);
  require(estimator.reading().state == TiltState::Level, "3.8 clears the alarm");

  require(!estimator.configureAlarm(0.0f, 0.0f), "alarm must be positive");
  require(!estimator.configureAlarm(5.0f, 5.0f), "hysteresis must be below the alarm");
  require(!estimator.configureAlarm(5.0f, -1.0f), "hysteresis must not be negative");
  require(!estimator.configureAlarm(std::numeric_limits<float>::quiet_NaN(), 1.0f),
          "NaN alarm is rejected");
  requireNear(estimator.alarmDeg(), 5.0f, 0.0f, "rejected settings change nothing");
}

void motionIsReportedAndHeld() {
  TiltEstimator estimator = settledAt({0.0f, 0.0f, 1.0f});
  // A jolt: more than 1 g, as when the board is picked up.
  estimator.addSample(0.0f, 0.0f, 1.3f);
  require(estimator.reading().state == TiltState::Moving, "jolt is moving");
  require(std::strcmp(estimator.zeroRejection(), "moving") == 0, "no zero while moving");
  require(!estimator.setZero(), "setZero fails while moving");
  require(!estimator.hasZero(), "failed setZero stores nothing");

  // Held for one second of quiet samples, then released.
  int quiet = 0;
  while (estimator.reading().state == TiltState::Moving) {
    estimator.addSample(0.0f, 0.0f, 1.0f);
    require(++quiet <= 200, "moving must end");
  }
  require(quiet >= TiltEstimator::kMovingHoldSamples, "moving is held for at least 1 s");
  require(quiet <= TiltEstimator::kMovingHoldSamples + 25, "moving ends soon after");
  require(estimator.reading().state == TiltState::Level, "back to level");
  requireNear(estimator.reading().inclineDeg, 0.0f, 0.05f, "filter recovered");

  // A quick flip changes direction without changing the magnitude.
  estimator.addSample(1.0f, 0.0f, 0.0f);
  require(estimator.reading().state == TiltState::Moving, "quick rotation is moving");

  // The level/tilted decision is frozen while moving.
  TiltEstimator tilted = settledAt(gravityAt(10.0f, 0.0f));
  require(tilted.reading().state == TiltState::Tilted, "tilted before the jolt");
  tilted.addSample(0.0f, 0.0f, 1.5f);
  require(tilted.reading().state == TiltState::Moving, "tilted board jolted");
  feed(tilted, gravityAt(10.0f, 0.0f), 100);
  require(tilted.reading().state == TiltState::Tilted, "still tilted afterwards");
}

void zeroReferenceMakesCurrentPoseLevel() {
  // The board rests on a 12 degree slope.
  const TiltVector slope = gravityAt(12.0f, 30.0f);
  TiltEstimator estimator;
  estimator.reset();
  estimator.addSample(slope.x, slope.y, slope.z);
  require(std::strcmp(estimator.zeroRejection(), "settling") == 0, "no zero while settling");
  require(!estimator.setZero(), "setZero fails while settling");
  feed(estimator, slope, TiltEstimator::kSettlingSamples);
  require(estimator.reading().state == TiltState::Tilted, "slope is tilted before zero");

  require(estimator.zeroRejection() == nullptr, "zero allowed at rest");
  require(estimator.setZero(), "setZero succeeds at rest");
  require(estimator.hasZero(), "zero stored");
  requireNear(estimator.reading().inclineDeg, 0.0f, 0.01f, "zeroed incline");
  requireNear(estimator.reading().tiltXDeg, 0.0f, 0.01f, "zeroed tilt x");
  requireNear(estimator.reading().tiltYDeg, 0.0f, 0.01f, "zeroed tilt y");
  require(estimator.reading().state == TiltState::Level, "zeroed pose is level");
  // The sensor-frame vector is reported unchanged.
  requireNear(estimator.reading().gravityG.x, slope.x, 0.0001f, "raw x kept");

  // The incline is now the angle from the reference, whatever the direction.
  const TiltVector steeper = gravityAt(18.0f, 30.0f);
  rampTo(estimator, slope, steeper, 100);
  requireNear(estimator.reading().inclineDeg, 6.0f, 0.02f, "6 degrees beyond the slope");
  require(estimator.reading().state == TiltState::Tilted, "6 degrees from zero is tilted");
  const TiltVector flat = {0.0f, 0.0f, 1.0f};
  rampTo(estimator, steeper, flat, 300);
  requireNear(estimator.reading().inclineDeg, 12.0f, 0.02f, "flat is 12 degrees from zero");

  estimator.clearZero();
  require(!estimator.hasZero(), "zero removed");
  requireNear(estimator.reading().inclineDeg, 0.0f, 0.02f, "absolute incline again");
  require(estimator.reading().state == TiltState::Level, "flat is level again");

  // An offset far from 1 g (a faulty or saturated axis) is not a usable reference.
  TiltEstimator wrong = settledAt({0.0f, 0.0f, 1.2f});
  require(std::strcmp(wrong.zeroRejection(), "moving") == 0 ||
              std::strcmp(wrong.zeroRejection(), "not_1g") == 0,
          "1.2 g is rejected as a reference");
  require(!wrong.setZero(), "setZero fails away from 1 g");

  // Upside-down reference: the ambiguous rotation still yields 0 degrees.
  TiltEstimator inverted = settledAt({0.0f, 0.0f, -1.0f});
  require(inverted.setZero(), "upside-down zero accepted");
  requireNear(inverted.reading().inclineDeg, 0.0f, 0.01f, "upside-down zeroed incline");
}

void nonFiniteSamplesAreIgnored() {
  TiltEstimator estimator = settledAt(gravityAt(3.0f, 0.0f));
  const float before = estimator.reading().tiltXDeg;
  require(!estimator.addSample(std::numeric_limits<float>::quiet_NaN(), 0.0f, 1.0f),
          "NaN rejected");
  require(!estimator.addSample(0.0f, std::numeric_limits<float>::infinity(), 1.0f),
          "infinity rejected");
  requireNear(estimator.reading().tiltXDeg, before, 0.0f, "reading unchanged");
  require(estimator.reading().state == TiltState::Level, "state unchanged");
}

void resetClearsEverything() {
  TiltEstimator estimator = settledAt(gravityAt(10.0f, 0.0f));
  require(estimator.setZero(), "zero before reset");
  estimator.reset();
  require(!estimator.hasReading() && !estimator.hasZero(), "reset clears reading and zero");
  require(estimator.reading().state == TiltState::Settling, "reset returns to settling");
}

void setAxis(uint8_t reg, int16_t value) {
  Wire.registers[reg] = static_cast<uint8_t>(value & 0xFF);
  Wire.registers[reg + 1] = static_cast<uint8_t>((static_cast<uint16_t>(value) >> 8) & 0xFF);
}

void driverConfiguresAndReads() {
  Wire = TestWire();
  Lis2dw12Tilt sensor;
  int16_t x = 1, y = 2, z = 3;
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::BusError, "not ready before begin");
  require(!sensor.begin(0x76), "only the LIS2DW12 addresses are accepted");
  require(Wire.writes.empty(), "nothing written to a foreign address");

  require(sensor.begin(0x18), "begin succeeds");
  require(Wire.lastAddress == 0x18, "uses the given address");
  require(Wire.writes.front() == std::make_pair<uint8_t, uint8_t>(0x21, 0x40),
          "soft reset comes first");
  require(Wire.writes.back() == std::make_pair<uint8_t, uint8_t>(0x20, 0x44),
          "ODR is enabled last: 50 Hz high-performance");
  require(Wire.registers[0x21] == 0x0C, "BDU and address auto-increment");
  require(Wire.registers[0x25] == 0x04, "+/-2 g, low noise, ODR/2");
  require(Wire.registers[0x23] == 0x00 && Wire.registers[0x24] == 0x00,
          "no interrupt routed to D3");

  Wire.registers[0x27] = 0x00;
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::NoData, "no new sample");
  require(x == 1 && y == 2 && z == 3, "outputs untouched without data");

  Wire.registers[0x27] = 0x01;
  setAxis(0x28, 16384);
  setAxis(0x2A, -16384);
  setAxis(0x2C, -4);
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::Ok, "sample read");
  require(x == 16384 && y == -16384 && z == -4, "little-endian signed decoding");
  requireNear(x * Lis2dw12Tilt::kRawToG, 1.0f, 0.001f, "16384 counts is 1 g at +/-2 g");
}

void driverReportsBusErrors() {
  Wire = TestWire();
  Wire.registers[0x0F] = 0x33;
  Lis2dw12Tilt wrongChip;
  require(!wrongChip.begin(0x18), "wrong WHO_AM_I rejected");

  Wire = TestWire();
  Wire.resetStuck = true;
  Lis2dw12Tilt stuck;
  const uint64_t started = host_clock::nowUs;
  require(!stuck.begin(0x18), "stuck soft reset fails");
  require(host_clock::nowUs - started <= 200000, "reset wait is bounded");

  for (uint8_t reg : {0x20, 0x21, 0x23, 0x24, 0x25}) {
    Wire = TestWire();
    Wire.failWrites.insert(reg);
    Lis2dw12Tilt sensor;
    require(!sensor.begin(0x18), "a failed configuration write fails begin");
  }

  Wire = TestWire();
  Lis2dw12Tilt sensor;
  require(sensor.begin(0x19), "alternate address");
  Wire.registers[0x27] = 0x01;
  int16_t x = 7, y = 8, z = 9;
  Wire.shortRead = true;
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::BusError, "short read");
  Wire.shortRead = false;
  Wire.negativeRead = true;
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::BusError, "read returns -1");
  Wire.negativeRead = false;
  Wire.failAddresses.insert(0x27);
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::BusError, "status NACK");
  Wire.failAddresses.clear();
  Wire.failAddresses.insert(0x28);
  require(sensor.readRaw(x, y, z) == Lis2dw12Tilt::Read::BusError, "data NACK");
  require(x == 7 && y == 8 && z == 9, "outputs untouched after errors");
}
}  // namespace

int main() {
  const struct {
    const char *name;
    void (*run)();
  } tests[] = {
      {"flat board reads zero", flatBoardReadsZero},
      {"angles follow the formulas", anglesFollowTheFormulas},
      {"filter smooths noise", filterSmoothsNoise},
      {"alarm uses hysteresis", alarmUsesHysteresis},
      {"motion is reported and held", motionIsReportedAndHeld},
      {"zero reference makes the current pose level", zeroReferenceMakesCurrentPoseLevel},
      {"non-finite samples are ignored", nonFiniteSamplesAreIgnored},
      {"reset clears everything", resetClearsEverything},
      {"driver configures and reads", driverConfiguresAndReads},
      {"driver reports bus errors", driverReportsBusErrors},
  };
  int failed = 0;
  for (const auto &test : tests) {
    try {
      test.run();
      std::cout << "ok   " << test.name << '\n';
    } catch (const std::exception &failure) {
      ++failed;
      std::cout << "FAIL " << test.name << ": " << failure.what() << '\n';
    }
  }
  std::cout << (failed ? "FAILED" : "All host tests passed") << '\n';
  return failed ? 1 : 0;
}
