// 真实库：Adafruit VC0706 走 SoftwareSerial 拍一张，把长度和前两个字节打到串口
#include <Adafruit_VC0706.h>
#include <SoftwareSerial.h>

SoftwareSerial link(2, 3);
Adafruit_VC0706 cam(&link);

void setup() {
  Serial.begin(115200);
  if (!cam.begin()) { Serial.println("cam-fail"); return; }
  Serial.print("ver=");
  Serial.println(cam.getVersion() ? "ok" : "none");
  cam.setImageSize(VC0706_640x480);
  Serial.print("size=");
  Serial.println(cam.getImageSize());
  if (!cam.takePicture()) { Serial.println("snap-fail"); return; }
  uint16_t len = cam.frameLength();
  Serial.print("len=");
  Serial.println(len);
  uint8_t *data = cam.readPicture(2);
  Serial.print("head=");
  Serial.print(data[0], HEX);
  Serial.print(",");
  Serial.println(data[1], HEX);
}

void loop() {}
