/*
 * [INPUT]: IRremote 4.7.1 receiving NEC on the receiver OUT pin (UNO D2, ESP32-C3 GPIO4).
 * [OUTPUT]: One line per decoded frame: protocol, address, command and whether it was a repeat; then "IR done".
 * [POS]: Real firmware fixture for ir-receiver.firmware.test.mjs; every value comes from the receiver waveform.
 */
#include <IRremote.hpp>

#if defined(ARDUINO_ARCH_ESP32)
const uint8_t IR_PIN = 4;
#else
const uint8_t IR_PIN = 2;
#endif

void setup() {
  Serial.begin(115200);
  IrReceiver.begin(IR_PIN, DISABLE_LED_FEEDBACK);
  // IRremote counts the idle time since begin() as the gap before the first mark: a mark within RECORD_GAP_MICROS is
  // discarded, and a frame within NEC_MAXIMUM_REPEAT_DISTANCE is flagged as a repeat. A real first press comes after
  // the remote has been idle, so the harness presses only once that distance has passed.
  delay(NEC_MAXIMUM_REPEAT_DISTANCE / 1000 + 1);
  Serial.println("ready");
  uint8_t frames = 0;
  unsigned long start = millis();
  while (frames < 4 && millis() - start < 3000) {
    if (!IrReceiver.decode()) continue;
    const IRData &d = IrReceiver.decodedIRData;
    Serial.print(getProtocolString(d.protocol)); Serial.print(' ');
    Serial.print(d.address, HEX); Serial.print(' ');
    Serial.print(d.command, HEX); Serial.print(' ');
    Serial.println((d.flags & IRDATA_FLAGS_IS_REPEAT) ? "repeat" : "new");
    IrReceiver.resume();
    frames++;
  }
  Serial.println("IR done");
}

void loop() {}
