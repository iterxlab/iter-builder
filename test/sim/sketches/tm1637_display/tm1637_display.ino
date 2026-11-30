// 真实库：avishorp TM1637Display 1.2.0，靠 pinMode 切 OUTPUT/INPUT 位翻转两线协议（模块上拉给高电平），第 9 个时钟读 ACK。
// 三段内容各停 300 ms：12:34（冒号，亮度 5）→ " -42"（亮度 2）→ bEEF（关显示，亮度 7）；UNO 用 D2/D3，ESP32 族用 GPIO4/GPIO5。
#include <TM1637Display.h>

#if defined(ESP32)
const uint8_t CLK = 4, DIO = 5;
#else
const uint8_t CLK = 2, DIO = 3;
#endif

TM1637Display display(CLK, DIO);

void setup() {
  Serial.begin(115200);
  display.setBrightness(5);
  display.showNumberDecEx(1234, 0b01000000, true);
  Serial.println("phase=clock");
  delay(300);
  display.setBrightness(2);
  display.showNumberDec(-42);
  Serial.println("phase=negative");
  delay(300);
  display.setBrightness(7, false);
  display.showNumberHexEx(0xbeef);
  Serial.println("phase=off");
}

void loop() {}
