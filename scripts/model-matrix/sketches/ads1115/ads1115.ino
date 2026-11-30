// model-matrix: Adafruit ADS1X15 2.6.2 - examples/singleended + continuous core calls (begin, setGain, readADC_SingleEnded, startADCReading).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_ADS1X15.h>
Adafruit_ADS1115 ads;
void sample(const char *tag) {
  int16_t a0 = ads.readADC_SingleEnded(0);
  int16_t a1 = ads.readADC_SingleEnded(1);  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(a0); Serial.print(' '); Serial.println(a1);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!ads.begin(0x48)) { MM_FAIL("begin"); return; }
  ads.setGain(GAIN_ONE);  // +/-4.096 V
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  ads.setGain(GAIN_TWO);  // +/-2.048 V
  sample("third");
  ads.startADCReading(ADS1X15_REG_CONFIG_MUX_SINGLE_0, /*continuous=*/true);
  delay(20);
  Serial.print("MM cont "); Serial.println(ads.getLastConversionResults());
  MM_DONE();
}
void loop() {}
