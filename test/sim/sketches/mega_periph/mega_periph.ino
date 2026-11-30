// Mega：Servo 走 Timer5，tone 走 Timer2，PWM 分布在 Timer0/1/3/4；验证定时器向量和比较输出脚都不是 UNO 的
#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <SPI.h>
#include <Servo.h>
#include <Wire.h>

Servo arm;
Adafruit_ST7789 tft(53, 49, 48);

void setup() {
  Serial.begin(115200);
  pinMode(2, INPUT_PULLUP);
  pinMode(13, OUTPUT);
  arm.attach(22);
  arm.write(90);
  tone(30, 1000);
  analogWrite(4, 64);
  analogWrite(11, 64);
  analogWrite(5, 64);
  analogWrite(6, 64);
  Wire.begin();
  Wire.beginTransmission(0x68); Wire.write(0x75); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  Serial.print("who="); Serial.println(Wire.read(), HEX);
  tft.init(240, 320);
  tft.fillScreen(ST77XX_GREEN);
  Serial.print("a0="); Serial.println(analogRead(A0));
  Serial.println("ready");
}

void loop() { digitalWrite(13, digitalRead(2) == LOW ? HIGH : LOW); }
