// Rob Tillaart DHT20 0.3.3 against the aht device with model dht20 (DHT20 Data Sheet V1.0, 7.4): begin() probes 0x38,
// readStatus() & 0x18 == 0x18 after the 100 ms start-up, read() triggers 0xAC 0x33 0x00, polls the busy bit, reads 7 bytes and checks the CRC8.
// "ready<N>" lets the host change temperature and humidity; the library refuses reads closer than 1 s, so the sketch waits 1.1 s.
#include <Wire.h>
#include "DHT20.h"

DHT20 sensor(&Wire);

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  int rc = sensor.read();
  Serial.print(tag); Serial.print(' '); Serial.print(rc); Serial.print(' ');
  Serial.print(sensor.getTemperature(), 4); Serial.print(' '); Serial.println(sensor.getHumidity(), 4);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("begin "); Serial.println(sensor.begin());
  delay(1100);  // read() refuses calls within 1 s of the last read, and _lastRead starts at 0
  Serial.print("status "); Serial.println(sensor.readStatus() & 0x18);
  show("m1");
  ready(1);
  delay(1100);
  show("m2");
  Serial.println("DP done");
}
void loop() {}
