// Pico：真实库的舵机（PIO）、tone（PIO）、ST7789（硬件 SPI）、DHT、VC0706（硬件 UART1），上电计数验证冷启动
#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <Adafruit_VC0706.h>
#include <DHT.h>
#include <SPI.h>
#include <Servo.h>

Servo arm;
DHT air(2, DHT22);
Adafruit_ST7789 tft(&SPI, 17, 20, 21);
Adafruit_VC0706 cam(&Serial2);

void setup() {
  Serial1.begin(115200);
  Serial1.println("boot");
  pinMode(25, OUTPUT);
  digitalWrite(25, HIGH);
  arm.attach(3);
  arm.write(45);
  tone(6, 2000);
  analogWrite(7, 64);
  SPI.setTX(19); SPI.setSCK(18);
  tft.init(240, 320);
  tft.fillScreen(ST77XX_BLUE);
  Serial1.println("tft-ok");
  Serial2.setTX(8); Serial2.setRX(9);
  air.begin();
  if (cam.begin()) { Serial1.print("cam-len="); cam.takePicture(); Serial1.println(cam.frameLength()); } else Serial1.println("cam-fail");
}

void loop() {
  static bool done = false;
  if (done || millis() < 2100) return;
  done = true;
  Serial1.print("t="); Serial1.println(air.readTemperature(), 1);
}
