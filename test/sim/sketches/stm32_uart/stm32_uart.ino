// 真实库：Adafruit VC0706 走第二路硬件串口（PA2/PA3）拍一张；控制台还在第一路
#include <Adafruit_VC0706.h>

Uart link(PA3, PA2);
Adafruit_VC0706 cam(&link);

void setup() {
  Serial.begin(115200);
  if (!cam.begin()) { Serial.println("cam-fail"); return; }
  if (!cam.takePicture()) { Serial.println("snap-fail"); return; }
  Serial.print("len=");
  Serial.println(cam.frameLength());
  uint8_t *data = cam.readPicture(2);
  Serial.print("head=");
  Serial.print(data[0], HEX);
  Serial.print(",");
  Serial.println(data[1], HEX);
}

void loop() {}
