// E7 max6675: Adafruit "MAX6675 library" 1.1.2 (bit-banged: SCK low, read SO, SCK high, 16 clocks).
// The host injects a temperature, then an open thermocouple, then powers the chip off; each phase prints one reading.
// readCelsius() pulls CS low (stopping the conversion) and back high (starting the next one), so every read waits
// longer than the 220 ms conversion time.
#include <max6675.h>

#if defined(ARDUINO_ARCH_ESP32)
const int SCK_PIN = 4, CS_PIN = 7, SO_PIN = 5;
#else
const int SCK_PIN = 6, CS_PIN = 5, SO_PIN = 4;
#endif

MAX6675 thermocouple(SCK_PIN, CS_PIN, SO_PIN);

static void reading(const char *tag) {
  delay(500);
  Serial.print(tag);
  Serial.print(' ');
  Serial.println(thermocouple.readCelsius());
}

static void waitFor(const char *tag) {
  Serial.println(tag);
  delay(50);
}

void setup() {
  Serial.begin(115200);
  reading("a");
  waitFor("ready1");
  reading("b");
  delay(300);
  reading("b2");
  waitFor("ready2");
  reading("c");
  waitFor("ready3");
  reading("d");
  Serial.println("MAX6675 done");
}

void loop() {}
