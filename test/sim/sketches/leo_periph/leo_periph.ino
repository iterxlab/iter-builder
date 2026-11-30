// Leonardo/Pro Micro：Serial 是 USB CDC（while(!Serial) 要等电脑打开串口），Serial1 走 USART1；Servo 走 Timer1，tone 走 Timer3
#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <SPI.h>
#include <Servo.h>
#include <Wire.h>

Servo arm;
Adafruit_ST7789 tft(10, 8, 7);

void setup() {
  Serial.begin(115200);
  while (!Serial) {}
  Serial.println("usb-cdc");
  pinMode(12, INPUT_PULLUP);
  pinMode(13, OUTPUT);
  arm.attach(9);
  arm.write(90);
  tone(4, 1000);
  analogWrite(3, 64);
  Serial1.begin(38400);
  Serial1.write(0x56); Serial1.write((uint8_t)0x00); Serial1.write(0x11); Serial1.write((uint8_t)0x00);
  Wire.begin();
  Wire.beginTransmission(0x68); Wire.write(0x75); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  Serial.print("who="); Serial.println(Wire.read(), HEX);
  tft.init(240, 320);
  tft.fillScreen(ST77XX_GREEN);
  Serial.print("a0="); Serial.println(analogRead(A0));
  Serial.println("ready");
}

void loop() {
  digitalWrite(13, digitalRead(12) == LOW ? HIGH : LOW);
  while (Serial1.available()) Serial.write(Serial1.read());
  if (Serial.available()) { Serial.print("echo:"); Serial.println((char)Serial.read()); }
}
