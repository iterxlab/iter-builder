// STM32duino 内核的真实外设：串口、按键上拉、硬件 PWM、ADC、Wire、millis；引脚用芯片名，Blue Pill 和 Black Pill 同一份
#include <Wire.h>

void setup() {
  Serial.begin(115200);
  Serial.println("boot");
  pinMode(PC13, OUTPUT);
  pinMode(PC14, OUTPUT);
  pinMode(PB0, INPUT_PULLUP);
  analogWrite(PA0, 64);
  Wire.begin();
  Wire.beginTransmission(0x68);
  Wire.write(0x75);
  Serial.print("ack68=");
  Serial.println(Wire.endTransmission(false));
  Wire.requestFrom(0x68, 1);
  Serial.print("who=");
  Serial.println(Wire.read(), HEX);
  Wire.beginTransmission(0x20);
  Serial.print("ack20=");
  Serial.println(Wire.endTransmission());
  Serial.println("ready");
}

void loop() {
  static uint32_t last = 0;
  static bool on = false;
  static uint32_t lastAdc = 0;
  digitalWrite(PC13, digitalRead(PB0) == LOW ? HIGH : LOW);
  if (millis() - last >= 50) {
    last = millis();
    on = !on;
    digitalWrite(PC14, on);
  }
  if (millis() - lastAdc >= 200) {
    lastAdc = millis();
    Serial.print("adc=");
    Serial.println(analogRead(PA1));
  }
}
