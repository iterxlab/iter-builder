#include <Wire.h>
#include <Adafruit_PCF8574.h>
Adafruit_PCF8574 gpio;
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(4, INPUT); pinMode(5, OUTPUT); digitalWrite(5, HIGH); pinMode(6, INPUT_PULLUP);
  Serial.print("begin "); Serial.println(gpio.begin(0x20));
  gpio.pinMode(0, OUTPUT); gpio.pinMode(1, INPUT_PULLUP);
  gpio.digitalWrite(0, LOW); delay(2); int low = digitalRead(4);
  gpio.digitalWrite(0, HIGH); delay(2); int high = digitalRead(4);
  digitalWrite(5, LOW); delay(2); int irq = digitalRead(6);
  int input = gpio.digitalRead(1); delay(2); int cleared = digitalRead(6);
  Serial.print("pcf "); Serial.print(low); Serial.print(' '); Serial.print(high); Serial.print(' ');
  Serial.print(input); Serial.print(' '); Serial.print(irq); Serial.print(' '); Serial.println(cleared);
  Adafruit_PCF8574 absent; Serial.print("absent "); Serial.println(absent.begin(0x21));
  Serial.println("power-off"); delay(50);
  Wire.beginTransmission(0x20); Serial.print("off "); Serial.println(Wire.endTransmission() != 0);
  Serial.println("power-on"); delay(50);
  Serial.print("restored "); Serial.println(gpio.begin(0x20));
  Serial.println("register-pins done");
}
void loop() {}
