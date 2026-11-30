#include <SPI.h>
#include <Wire.h>

void report(const char *label) {
  Wire.beginTransmission(0x52);
  Serial.print(label);
  Serial.print('=');
  Serial.print(Wire.endTransmission());
  digitalWrite(10, LOW);
  const byte value = SPI.transfer(0x91);
  digitalWrite(10, HIGH);
  Serial.print(',');
  Serial.println(value, HEX);
}

void setup() {
  Serial.begin(115200);
  for (byte pin = 2; pin <= 4; ++pin) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, HIGH);
  }
  pinMode(10, OUTPUT);
  digitalWrite(10, HIGH);
  Wire.begin();
  SPI.begin();
  report("enabled");
  digitalWrite(4, LOW);
  report("disabled");
  digitalWrite(4, HIGH);
  report("restored");
  digitalWrite(2, LOW);
  report("no-a");
  digitalWrite(2, HIGH);
  digitalWrite(3, LOW);
  report("no-b");
  digitalWrite(3, HIGH);
  report("rails-restored");
}

void loop() {}
