/*
 * [INPUT]: AlashMHZ19 1.0.0 on UNO SoftwareSerial (RX D7, TX D6) or ESP32-C3 Serial1 (RX GPIO7, TX GPIO6) at 9600 8N1.
 * [OUTPUT]: the detection range set to 2000 ppm, ABC off, one concentration read, a zero-point calibration and a second read.
 * [POS]: Real firmware fixture for published.firmware.test.mjs; the test reads the mhz19 status events the firmware's commands cause.
 */
#include <AlashMHZ19.h>
#ifdef ARDUINO_ARCH_ESP32
#define co2Port Serial1
#else
#include <SoftwareSerial.h>
SoftwareSerial co2Port(7, 6);
#endif

AlashMHZ19 co2(co2Port);

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  co2Port.begin(9600, SERIAL_8N1, 7, 6);
#else
  co2Port.begin(9600);
#endif
  co2.begin();
  co2.setRange(2000);
  co2.setAutoCalibration(false);
  delay(20);
  if (!co2.read(500)) { Serial.println("no read"); return; }
  Serial.print("ppm "); Serial.println(co2.co2());
  co2.calibrateZero();
  delay(20);
  if (!co2.read(500)) { Serial.println("no read"); return; }
  Serial.print("zeroed "); Serial.println(co2.co2());
  Serial.println("MHZ done");
}

void loop() {}
