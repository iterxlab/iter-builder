// 验证 ESP32 族第二路串口：真实 Adafruit VC0706 库走 Serial1 拍一张，引脚来自固件配置；Serial（UART0）的控制台输入与之共存
#include <Adafruit_VC0706.h>

const int CAM_RX = 4, CAM_TX = 5;

Adafruit_VC0706 cam(&Serial1);

void setup() {
  Serial.begin(115200);
  Serial1.setPins(CAM_RX, CAM_TX);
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
  Serial.println("ready");
}

void loop() {
  while (Serial.available()) {
    Serial.print("echo:");
    Serial.println(static_cast<char>(Serial.read()));
  }
  delay(5);
}
