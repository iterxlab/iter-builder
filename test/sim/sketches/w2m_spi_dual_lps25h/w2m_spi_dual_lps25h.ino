// [INPUT] Adafruit LPS2X 2.0.6 on UNO SPI, CS D10.
// [OUTPUT] Pressure in hPa and temperature in degrees Celsius across a live change.
// [POS] LPS25H firmware fixture for w2m-spi-dual.test.mjs.
// [PROTOCOL] ST LPS25H MEMS pressure sensor, DocID023722 Rev 3, §§5.3, 7.13–7.17.
#include <SPI.h>
#include <Adafruit_LPS2X.h>

Adafruit_LPS25 lps;

void sample(const char *tag) {
  sensors_event_t pressure, temperature;
  lps.getEvent(&pressure, &temperature);
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(pressure.pressure, 5);
  Serial.print(' ');
  Serial.println(temperature.temperature, 5);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin ");
  bool ok = lps.begin_SPI(10);
  Serial.println(ok);
  if (!ok) return;
  delay(100);
  sample("first");
  Serial.println("update");
  delay(100);
  sample("second");
  Serial.println("done");
}

void loop() {}
