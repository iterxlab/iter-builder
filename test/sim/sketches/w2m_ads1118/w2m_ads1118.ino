/**
 * [INPUT]: ADS1118 library@1.0.3 and Arduino UNO hardware SPI, CS on D10.
 * [OUTPUT]: Two sets of single-ended mV, differential mV and die temperature in °C.
 * [POS]: Firmware fixture for w2m-ads1118.test.mjs. Wire format from TI ADS1118 Ultrasmall, Low-Power,
 *        SPI-Compatible, 16-Bit Analog-to-Digital Converter with Internal Reference and Temperature Sensor,
 *        SBAS457F (September 2019), §§9.3, 9.5–9.6.
 * [PROTOCOL]: Update this header when behavior changes and check AGENTS.md.
 */
#include <ADS1118.h>
#include <SPI.h>

ADS1118 ads(10);

void sample(const char *tag) {
  const double mv0 = ads.getMilliVolts(ads.AIN_0);
  const double mv01 = ads.getMilliVolts(ads.DIFF_0_1);
  double temperature = ads.getTemperature();
  if (temperature < 0) {
    // On AVR, library 1.0.3 shifts the magnitude of negative temperatures twice.
    // It has already waited for the conversion. Read with NOP and decode the signed word.
    digitalWrite(10, LOW);
    const int16_t raw = SPI.transfer16(0);
    digitalWrite(10, HIGH);
    temperature = (raw / 4) * 0.03125;
  }
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(mv0, 3);
  Serial.print(' ');
  Serial.print(mv01, 3);
  Serial.print(' ');
  Serial.println(temperature, 3);
}

void setup() {
  Serial.begin(115200);
  ads.begin();
  ads.setSamplingRate(ads.RATE_860SPS);
  ads.setFullScaleRange(ads.FSR_4096);
  ads.setSingleShotMode();
  sample("v1");
  Serial.println("ready1");
  Serial.flush();
  delay(20);
  sample("v2");
  Serial.println("W2M done");
}

void loop() {}
