#include <Arduino.h>
#include <Wire.h>

#include "Lis2dw12Tilt.h"
#include "TiltEstimator.h"

namespace {
constexpr uint32_t kReportIntervalMs = 100;  // 10 lines per second
constexpr uint32_t kSampleTimeoutMs = 500;   // 25 missed samples at 50 Hz
constexpr float kAlarmDeg = 5.0f;            // "tilted" at or above this incline
constexpr float kHysteresisDeg = 1.0f;       // back to "level" at kAlarmDeg - this

Lis2dw12Tilt accelerometer;
TiltEstimator estimator;
bool sensorReady = false;
uint32_t previousReportMs = 0;
uint32_t lastSampleMs = 0;

void fatalError(const char *reason) {
  sensorReady = false;
  Serial.print("# fatal,reason=");
  Serial.println(reason);
  Serial.println("# Check I2C/power and reset the board.");
}

void printInfo() {
  Serial.print("# tilt_info,odr_hz=");
  Serial.print(Lis2dw12Tilt::kOutputDataRateHz);
  Serial.print(",range_g=");
  Serial.print(Lis2dw12Tilt::kRangeG);
  Serial.print(",report_hz=");
  Serial.print(1000 / kReportIntervalMs);
  Serial.print(",alarm_deg=");
  Serial.print(estimator.alarmDeg(), 1);
  Serial.print(",hysteresis_deg=");
  Serial.print(estimator.hysteresisDeg(), 1);
  Serial.print(",zero=");
  Serial.print(estimator.hasZero() ? 1 : 0);
  Serial.println(",source=hardware");
  Serial.println("time_ms,x_g,y_g,z_g,tilt_x_deg,tilt_y_deg,incline_deg,state");
}

void printReading(uint32_t now) {
  const TiltReading &reading = estimator.reading();
  Serial.print(now);
  Serial.print(',');
  Serial.print(reading.gravityG.x, 4);
  Serial.print(',');
  Serial.print(reading.gravityG.y, 4);
  Serial.print(',');
  Serial.print(reading.gravityG.z, 4);
  Serial.print(',');
  Serial.print(reading.tiltXDeg, 2);
  Serial.print(',');
  Serial.print(reading.tiltYDeg, 2);
  Serial.print(',');
  Serial.print(reading.inclineDeg, 2);
  Serial.print(',');
  Serial.println(tiltStateName(reading.state));
}

// One-letter commands from the serial monitor or the viewer:
//   z = make the current pose 0 degrees, r = remove that reference,
//   i = print the settings line again. Other bytes (CR/LF etc.) are ignored.
void handleCommands() {
  while (Serial.available() > 0) {
    const int command = Serial.read();
    if (command == 'z') {
      const char *rejection = estimator.zeroRejection();
      if (rejection == nullptr && estimator.setZero()) {
        const TiltVector &zero = estimator.zeroReference();
        Serial.print("# zero_set,x_g=");
        Serial.print(zero.x, 4);
        Serial.print(",y_g=");
        Serial.print(zero.y, 4);
        Serial.print(",z_g=");
        Serial.println(zero.z, 4);
      } else {
        Serial.print("# zero_rejected,reason=");
        Serial.println(rejection != nullptr ? rejection : "unknown");
      }
    } else if (command == 'r') {
      estimator.clearZero();
      Serial.println("# zero_cleared");
    } else if (command == 'i') {
      printInfo();
    }
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  delay(1000);  // 電源投入直後のセンサー安定とシリアル接続を待つ。
  Serial.println("\n# AI05 accel_tilt_level / Leafony AP03");
  Serial.println("# SDA=PB9, SCL=PB8, I2C=400kHz. Commands: z=zero here, r=reset zero, i=info");
  Serial.println("# Keep the board still for 1 s after reset.");

  Wire.setSDA(PB9);
  Wire.setSCL(PB8);
  Wire.begin();
  Wire.setClock(400000);

  estimator.reset();
  estimator.configureAlarm(kAlarmDeg, kHysteresisDeg);

  // 現行基板は SA0=GND (0x18)。SA0=High の実装にも対応する。
  uint8_t detectedAddress = 0;
  const uint8_t addresses[] = {0x18, 0x19};
  for (uint8_t address : addresses) {
    if (accelerometer.begin(address)) {
      detectedAddress = address;
      break;
    }
  }
  if (detectedAddress == 0) {
    Serial.println("# fatal,reason=initialization_failed");
    Serial.println("# LIS2DW12 not ready at 0x18/0x19. Check I2C/power and reset.");
    return;
  }
  Serial.print("# LIS2DW12 ready at 0x");
  Serial.println(detectedAddress, HEX);
  sensorReady = true;
  printInfo();
  lastSampleMs = millis();
  previousReportMs = lastSampleMs;
}

void loop() {
  if (!sensorReady) {
    delay(100);
    return;
  }
  handleCommands();

  const uint32_t now = millis();
  int16_t x = 0;
  int16_t y = 0;
  int16_t z = 0;
  switch (accelerometer.readRaw(x, y, z)) {
    case Lis2dw12Tilt::Read::Ok:
      lastSampleMs = now;
      estimator.addSample(x * Lis2dw12Tilt::kRawToG, y * Lis2dw12Tilt::kRawToG,
                          z * Lis2dw12Tilt::kRawToG);
      break;
    case Lis2dw12Tilt::Read::BusError:
      fatalError("i2c_read_failed");
      return;
    case Lis2dw12Tilt::Read::NoData:
      // millis() の桁あふれにも対応。
      if (static_cast<uint32_t>(now - lastSampleMs) >= kSampleTimeoutMs) {
        fatalError("sample_timeout");
        return;
      }
      break;
  }

  if (estimator.hasReading() &&
      static_cast<uint32_t>(now - previousReportMs) >= kReportIntervalMs) {
    previousReportMs = now;
    printReading(now);
  }
  delay(1);  // 50 Hz（20 ms周期）のデータ更新より十分短い間隔で確認する。
}
