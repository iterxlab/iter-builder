#include <Wire.h>
#include <Adafruit_MCP4725.h>
Adafruit_MCP4725 dac;
void sample(uint16_t code) {
  dac.setVoltage(code, false); delay(2);
#ifdef ARDUINO_ARCH_ESP32
  Serial.print("mv "); Serial.println(analogReadMilliVolts(2));
#else
  Serial.print("adc "); Serial.println(analogRead(A0));
#endif
}
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9); analogSetPinAttenuation(2, ADC_11db);
#else
  Wire.begin();
#endif
  Serial.print("begin "); Serial.println(dac.begin(0x62));
  sample(1024); sample(3072); sample(4095);
  Adafruit_MCP4725 absent; Serial.print("absent "); Serial.println(absent.begin(0x63));
  Serial.println("power-off"); delay(50);
  Wire.beginTransmission(0x62); Serial.print("off "); Serial.println(Wire.endTransmission() != 0);
  Serial.println("power-on"); delay(50);
  Serial.print("restored "); Serial.println(dac.begin(0x62));
  Serial.println("register-pins done");
}
void loop() {}
