#pragma once

#include <Arduino.h>
#include <Wire.h>

#include "TiltEstimator.h"

// LIS2DW12 as a continuous 50 Hz gravity sensor. Registers follow ST DS11811:
// https://www.st.com/resource/en/datasheet/lis2dw12.pdf
// Use Wire directly so NACKs and short reads propagate to the caller.
class Lis2dw12Tilt {
 public:
  enum class Read : uint8_t { Ok, NoData, BusError };

  static constexpr uint16_t kOutputDataRateHz = TiltEstimator::kOutputDataRateHz;
  static constexpr uint8_t kRangeG = 2;
  // 14-bit +/-2 g output is left-aligned in a 16-bit word: 0.244 mg / 4.
  static constexpr float kRawToG = 0.000061f;

  bool begin(uint8_t address) {
    ready_ = false;
    if (address != 0x18 && address != 0x19) {
      return false;
    }
    address_ = address;
    uint8_t id = 0;
    if (!readRegisters(kWhoAmI, &id, 1) || id != 0x44 ||
        !writeRegister(kCtrl2, 0x40)) {
      return false;
    }
    // Restore known defaults, with a bounded wait for SOFT_RESET to clear.
    const uint32_t resetStarted = millis();
    for (;;) {
      uint8_t ctrl2 = 0;
      if (!readRegisters(kCtrl2, &ctrl2, 1)) {
        return false;
      }
      if ((ctrl2 & 0x40) == 0) {
        break;
      }
      if (static_cast<uint32_t>(millis() - resetStarted) >= 100) {
        return false;
      }
      delay(1);
    }

    // CTRL2: BDU + IF_ADD_INC. No interrupt is routed; D3 stays unused.
    // CTRL6: +/-2 g, low noise, LPF1 at ODR/2. Smoothing is done in
    //        TiltEstimator, which also needs the unsmoothed samples to
    //        notice that the board is being moved.
    // CTRL1: ODR = 50 Hz (0b0100), high-performance mode (0b01).
    if (!writeRegister(kCtrl2, 0x0C) ||
        !writeRegister(kInt1Route, 0x00) ||
        !writeRegister(kInt2Route, 0x00) ||
        !writeRegister(kCtrl6, 0x04) ||
        !writeRegister(kCtrl1, 0x44)) {
      return false;
    }
    ready_ = true;
    return true;
  }

  // NoData is the normal result between two 20 ms samples.
  // Outputs are updated together only after a complete six-byte read.
  Read readRaw(int16_t &x, int16_t &y, int16_t &z) {
    if (!ready_) {
      return Read::BusError;
    }
    uint8_t status = 0;
    if (!readRegisters(kStatus, &status, 1)) {
      return Read::BusError;
    }
    if ((status & 0x01) == 0) {
      return Read::NoData;
    }
    uint8_t data[6];
    if (!readRegisters(kOutXL, data, sizeof(data))) {
      return Read::BusError;
    }
    x = decodeAxis(data);
    y = decodeAxis(data + 2);
    z = decodeAxis(data + 4);
    return Read::Ok;
  }

 private:
  static constexpr uint8_t kWhoAmI = 0x0F;
  static constexpr uint8_t kCtrl1 = 0x20;
  static constexpr uint8_t kCtrl2 = 0x21;
  static constexpr uint8_t kInt1Route = 0x23;
  static constexpr uint8_t kInt2Route = 0x24;
  static constexpr uint8_t kCtrl6 = 0x25;
  static constexpr uint8_t kStatus = 0x27;
  static constexpr uint8_t kOutXL = 0x28;

  static int16_t decodeAxis(const uint8_t *data) {
    return static_cast<int16_t>(static_cast<uint16_t>(data[0]) |
                                (static_cast<uint16_t>(data[1]) << 8));
  }

  bool writeRegister(uint8_t reg, uint8_t value) {
    Wire.beginTransmission(address_);
    Wire.write(reg);
    Wire.write(value);
    return Wire.endTransmission() == 0;
  }

  bool readRegisters(uint8_t reg, uint8_t *data, uint8_t length) {
    Wire.beginTransmission(address_);
    Wire.write(reg);
    if (Wire.endTransmission(false) != 0 ||
        Wire.requestFrom(address_, length) != length) {
      return false;
    }
    for (uint8_t i = 0; i < length; ++i) {
      const int value = Wire.read();
      if (value < 0) {
        return false;
      }
      data[i] = static_cast<uint8_t>(value);
    }
    return true;
  }

  uint8_t address_ = 0;
  bool ready_ = false;
};
