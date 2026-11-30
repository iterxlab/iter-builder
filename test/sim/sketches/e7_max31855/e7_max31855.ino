// E7 max31855: Adafruit MAX31855 library 1.4.2, one chip on hardware SPI (Adafruit_MAX31855(cs), SPI_MODE0, 1 MHz,
// no MOSI wire) and one on the library's software SPI (Adafruit_MAX31855(sclk, cs, miso), the example's default).
// The host injects temperatures, then faults, then powers the hardware chip off; each phase prints both readings.
// On ESP32 the software-SPI chip is not wired in the test circuit (BusIO's fast pin I/O bypasses the GPIO HAL there).
#include <SPI.h>
#include <Adafruit_MAX31855.h>

#if defined(ARDUINO_ARCH_ESP32)
const int HW_CS = 7, SW_CLK = 3, SW_CS = 10, SW_DO = 2;
#else
const int HW_CS = 10, SW_CLK = 5, SW_CS = 4, SW_DO = 3;
#endif

Adafruit_MAX31855 hw(HW_CS);
Adafruit_MAX31855 sw(SW_CLK, SW_CS, SW_DO);

static void reading(const char *tag, Adafruit_MAX31855 &tc) {
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(tc.readCelsius());
  Serial.print(' ');
  Serial.print(tc.readInternal(), 4);
  Serial.print(" err ");
  Serial.println(tc.readError());
}

static void phase(const char *hwTag, const char *swTag) {
  delay(300);
  reading(hwTag, hw);
  reading(swTag, sw);
}

void setup() {
  Serial.begin(115200);
  hw.begin();
  sw.begin();
  delay(250);
  phase("a hw", "a sw");
  Serial.println("ready1");
  phase("b hw", "b sw");
  Serial.println("ready2");
  phase("c hw", "c sw");
  Serial.println("ready3");
  phase("d hw", "d sw");
  Serial.println("ready4");
  phase("e hw", "e sw");
  Serial.println("MAX31855 done");
}

void loop() {}
