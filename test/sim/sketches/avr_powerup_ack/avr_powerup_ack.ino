/*
 * [INPUT]: an I2C sensor at 0x48 that does not acknowledge its address for 350 us after power-up (UNO A4/A5, powered with the board).
 * [OUTPUT]: "ack <endTransmission result>" for an address probe made as early as setup() can, then "POWERUP done". 0 = ACK, 2 = address NACK.
 *           No delay before the probe: on a real UNO the power-on reset time-out of the 0xFF low fuse (16K CK + 14 CK + 65 ms) has already passed.
 * [POS]: Real firmware fixture for avr-startup.firmware.test.mjs.
 */
#include <Wire.h>

void setup() {
  Wire.begin();
  Wire.beginTransmission(0x48);
  uint8_t r = Wire.endTransmission();
  Serial.begin(115200);
  Serial.print("ack "); Serial.println(r);
  Serial.println("POWERUP done");
}

void loop() {}
