/**
 * [INPUT]: UNO Wire on A4/A5 and Adafruit AM2320 sensor library 1.2.5.
 * [OUTPUT]: Two temperature/humidity pairs and a serial marker for live stimulus.
 * [POS]: Firmware test of Aosong AM2322 Product Manual V1.0 §5.4 and Schedule 1
 *        (AM2320 Product Manual, 2014 English edition, §8.2, Table 8).
 * [PROTOCOL]: Update this header on changes and check AGENTS.md.
 */
#include <Adafruit_AM2320.h>

Adafruit_AM2320 am2320;

void printReading(const char *tag) {
  float temperature = am2320.readTemperature();
  float humidity = am2320.readHumidity();
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(temperature, 1);
  Serial.print(' ');
  Serial.println(humidity, 1);
}

void setup() {
  Serial.begin(115200);
  if (!am2320.begin()) {
    Serial.println(F("AM2320 begin failed"));
    return;
  }
  printReading("v1");
  Serial.println(F("ready1"));
  Serial.flush();
  delay(2100);
  printReading("v2");
  Serial.println(F("W2M done"));
}

void loop() {}
