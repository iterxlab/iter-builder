// Adafruit MAX31856 library 1.2.7 (+ Adafruit BusIO) against the max31856 descriptor device (scripts/descriptor-pipeline step 3).
// One chip on hardware SPI (SPI_MODE1, 1 MHz); on AVR a second one on the library's software SPI constructor.
// begin() writes MASK 0, CR0 OCFAULT0, CJTO 0, type K, one-shot mode; each reading is readThermocoupleTemperature()
// (1SHOT, poll CR0 until it self-clears, read 0Ch..0Eh), readCJTemperature() (0Ah..0Bh) and readFault() (0Fh).
// The host injects a temperature, then one beyond type K's range, then an open thermocouple.
#include <SPI.h>
#include <Adafruit_MAX31856.h>

#if defined(ARDUINO_ARCH_ESP32)
const int HW_CS = 7;
#else
const int HW_CS = 10;
Adafruit_MAX31856 sw = Adafruit_MAX31856(4, 5, 6, 7);
#endif

Adafruit_MAX31856 hw = Adafruit_MAX31856(HW_CS);

static void reading(const char *tag, Adafruit_MAX31856 &tc) {
  float t = tc.readThermocoupleTemperature();
  Serial.print(tag); Serial.print(' ');
  Serial.print(t, 7); Serial.print(' ');
  Serial.print(tc.readCJTemperature(), 6); Serial.print(' ');
  Serial.println(tc.readFault());
}

static void phase(const char *tag) {
  reading(tag, hw);
#if !defined(ARDUINO_ARCH_ESP32)
  Serial.print("sw ");
  reading(tag, sw);
#endif
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.print(hw.begin());
#if !defined(ARDUINO_ARCH_ESP32)
  Serial.print(' '); Serial.print(sw.begin());
#endif
  Serial.println();
  Serial.print("type "); Serial.println(hw.getThermocoupleType());
  phase("a");
  Serial.println("ready1"); delay(20);
  phase("b");
  Serial.println("ready2"); delay(20);
  phase("c");
  Serial.println("DP done");
}

void loop() {}
