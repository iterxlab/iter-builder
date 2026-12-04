/**
 * [INPUT]: ADS1256@1.6.0 on UNO SPI, with DRDY D2, RESET D8, SYNC D9 and CS D10.
 * [OUTPUT]: Two pairs of single-ended and differential readings in volts on Serial.
 * [POS]: Firmware for the ADS1256 real-library integration test.
 * [PROTOCOL]: TI "Very Low Noise, 24-Bit Analog-to-Digital Converter", SBAS288K,
 * Register Map (MUX and ADCON) and Command Definitions (RDATA).
 */
#include <ADS1256.h>

ADS1256 A(2, 8, 9, 10, 2.500);

void printReadings(const char *tag) {
  A.setPGA(PGA_1);
  A.setMUX(SING_0);
  float v0 = A.convertToVoltage(A.readSingle());

  A.setPGA(PGA_4);
  A.setMUX(DIFF_2_3);
  float v23 = A.convertToVoltage(A.readSingle());

  Serial.print(tag);
  Serial.print(' ');
  Serial.print(v0, 6);
  Serial.print(' ');
  Serial.println(v23, 6);
}

void setup() {
  Serial.begin(115200);
  A.InitializeADC();
  A.setDRATE(DRATE_1000SPS);
  // The library enables waitForHighDRDY's polling loop only at >= 48 MHz.
  // Observe a full DRDY pulse on the UNO as well.
  while (digitalRead(2) == HIGH) {}
  while (digitalRead(2) == LOW) {}
  while (digitalRead(2) == HIGH) {}
  printReadings("v1");
  Serial.println("ready1");
  Serial.flush();
  printReadings("v2");
  Serial.println("W2M done");
}

void loop() {}
