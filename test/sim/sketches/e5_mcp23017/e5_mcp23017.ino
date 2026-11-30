#include <Wire.h>
#include <Adafruit_MCP23X17.h>
Adafruit_MCP23X17 gpio;
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(4, INPUT); pinMode(5, OUTPUT); digitalWrite(5, LOW);
  Serial.print("begin "); Serial.println(gpio.begin_I2C(0x20));
  gpio.pinMode(0, OUTPUT); gpio.pinMode(8, INPUT_PULLUP);
  gpio.digitalWrite(0, LOW); delay(2); int low = digitalRead(4);
  gpio.digitalWrite(0, HIGH); delay(2); int high = digitalRead(4);
  int inputLow = gpio.digitalRead(8); digitalWrite(5, HIGH); int inputHigh = gpio.digitalRead(8);
  Serial.print("mcp "); Serial.print(low); Serial.print(' '); Serial.print(high); Serial.print(' ');
  Serial.print(inputLow); Serial.print(' '); Serial.println(inputHigh);
  Adafruit_MCP23X17 absent; Serial.print("absent "); Serial.println(absent.begin_I2C(0x21));
  Serial.println("power-off"); delay(50);
  Wire.beginTransmission(0x20); Serial.print("off "); Serial.println(Wire.endTransmission() != 0);
  Serial.println("power-on"); delay(50);
  Serial.print("restored "); Serial.println(gpio.begin_I2C(0x20));
  Serial.println("register-pins done");
}
void loop() {}
