// E7 max31865: Adafruit MAX31865 library 1.6.2 (+ Adafruit BusIO), PT100 with a 430 ohm reference as on the Adafruit breakout.
// One chip on hardware SPI (Adafruit_MAX31865(cs): SPI_MODE1, 1 MHz); on AVR a second one on the library's software SPI
// (Adafruit_MAX31865(cs, di, do, clk), the example's default). Every reading is readRTD() (clear faults, VBIAS on, 10 ms,
// 1-shot, 65 ms, read 01h..02h, VBIAS off) and readFault(), whose default runs the automatic fault detection cycle.
// The host injects a temperature, an open element, a shorted element, an overvoltage, then powers the hardware chip off.
#include <SPI.h>
#include <Adafruit_MAX31865.h>

#if defined(ARDUINO_ARCH_ESP32)
const int HW_CS = 7;
#else
const int HW_CS = 10;
Adafruit_MAX31865 sw = Adafruit_MAX31865(4, 5, 6, 7);
#endif

Adafruit_MAX31865 hw = Adafruit_MAX31865(HW_CS);

static void reading(const char *tag, Adafruit_MAX31865 &rtd) {
  uint16_t raw = rtd.readRTD();
  Serial.print(tag);
  Serial.print(" raw ");
  Serial.print(raw);
  Serial.print(" t ");
  Serial.print(rtd.calculateTemperature(raw, 100, 430));
  Serial.print(" fault ");
  Serial.println(rtd.readFault());
}

static void phase(const char *tag) {
  delay(50);
  reading(tag, hw);
#if !defined(ARDUINO_ARCH_ESP32)
  Serial.print("sw ");
  reading(tag, sw);
#endif
}

void setup() {
  Serial.begin(115200);
  hw.begin(MAX31865_3WIRE);
#if !defined(ARDUINO_ARCH_ESP32)
  sw.begin(MAX31865_2WIRE);
#endif
  phase("a");
  Serial.println("ready1");
  phase("b");
  Serial.println("ready2");
  phase("c");
  Serial.println("ready3");
  phase("d");
  Serial.println("ready4");
  phase("e");
  Serial.println("ready5");
  phase("f");
  Serial.println("MAX31865 done");
}

void loop() {}
