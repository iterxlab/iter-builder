/**
 * [INPUT]: ADXL362@1.5.0 on Arduino Uno SPI, chip select D10.
 * [OUTPUT]: Device ID bytes and two signed XYZT samples separated by the ready1 stimulus marker.
 * [POS]: Firmware fixture for w2m-adxl362.test.mjs.
 * [PROTOCOL]: Analog Devices ADXL362, Micropower, 3-Axis, ±2 g/±4 g/±8 g Digital Output MEMS Accelerometer,
 *             Rev. F, Serial Communications and Register Map (Table 11).
 */
#include <SPI.h>
#include <ADXL362.h>

ADXL362 xl;

void printSample(const char *tag) {
  int16_t x, y, z, t;
  xl.readXYZTData(x, y, z, t);
  Serial.print(tag);
  Serial.print(' '); Serial.print(x);
  Serial.print(' '); Serial.print(y);
  Serial.print(' '); Serial.print(z);
  Serial.print(' '); Serial.println(t);
}

void setup() {
  Serial.begin(115200);
  xl.begin(10);
  byte ad = xl.SPIreadOneRegister(0x00);
  byte mst = xl.SPIreadOneRegister(0x01);
  byte part = xl.SPIreadOneRegister(0x02);
  Serial.print("id "); Serial.print(ad);
  Serial.print(' '); Serial.print(mst);
  Serial.print(' '); Serial.println(part);

  xl.beginMeasure();
  delay(20);
  printSample("v1");
  Serial.println("ready1");
  Serial.flush();
  delay(20);
  printSample("v2");
  Serial.println("W2M done");
}

void loop() {}
