// Adafruit HTU31D 1.1.3 against the htu31d descriptor device (scripts/descriptor-pipeline step 3): begin() resets (0x1E, delay 15 ms)
// and reads the serial number (0x0A) at 0x40, fails at 0x41; getEvent() sends Conversion 0x40, waits 20 ms, reads T&RH (0x00) with both CRCs;
// heater on/off. "ready<N>" lets the host set temperature and humidity.
#include <Wire.h>
#include <Adafruit_HTU31D.h>

Adafruit_HTU31D sensor;
Adafruit_HTU31D absent;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  sensors_event_t h, t;
  bool ok = sensor.getEvent(&h, &t);
  Serial.print(tag); Serial.print(' '); Serial.print(ok); Serial.print(' ');
  Serial.print(t.temperature, 4); Serial.print(' '); Serial.println(h.relative_humidity, 4);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.print(sensor.begin(0x40)); Serial.print(' '); Serial.println(absent.begin(0x41));
  Serial.print("serial "); Serial.println(sensor.readSerial());
  show("m1");
  ready(1);
  show("m2");
  Serial.print("heater "); Serial.print(sensor.enableHeater(true)); Serial.print(' '); Serial.println(sensor.enableHeater(false));
  Serial.println("DP done");
}
void loop() {}
