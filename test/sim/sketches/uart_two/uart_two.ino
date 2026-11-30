// 验证 Serial1 与 Serial2 是两条独立的线路：各接一个 VC0706，按 begin() 传入的引脚走，互不串扰；UART2 只有经典 ESP32 和 S3 有
#include <Adafruit_VC0706.h>

Adafruit_VC0706 first(&Serial1);
Adafruit_VC0706 second(&Serial2);

void setup() {
  Serial.begin(115200);
  Serial1.begin(38400, SERIAL_8N1, 16, 17);
  Serial2.begin(38400, SERIAL_8N1, 18, 19);
  Serial.print("first=");
  Serial.println(first.begin() && first.takePicture() ? first.frameLength() : 0);
  Serial.print("second=");
  Serial.println(second.begin() && second.takePicture() ? second.frameLength() : 0);
  Serial.println("ready");
}

void loop() { delay(100); }
