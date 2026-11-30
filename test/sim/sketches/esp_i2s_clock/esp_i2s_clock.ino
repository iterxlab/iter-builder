/*
 * [INPUT]: 真实 ESP_I2S 库（Arduino-ESP32 3.x），INMP441 类单声道麦克风的常见写法（32 位槽、左声道）。
 * [OUTPUT]: GPIO7 标记：开麦克风后拉高，逐个读 800 个采样后 end() 并拉低，100 ms 后重开再拉高；串口打印 begin/end 的返回值。
 * [POS]: i2s-clock.firmware.test.mjs 的固件；读的节拍、BCLK/WS 时钟的开停都由测试从电路里取证。
 * [PROTOCOL]: 变更时更新此头部。
 */
#include <ESP_I2S.h>

I2SClass i2s;
const int BCLK = 4, WS = 5, DIN = 6, MARK = 7;
bool streaming = false;
unsigned long samples = 0;
int restarts = 0;

void startMic() {
  i2s.setPins(BCLK, WS, -1, DIN);
  streaming = i2s.begin(I2S_MODE_STD, 8000, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT);
  Serial.printf("begin=%d\n", streaming);
  digitalWrite(MARK, HIGH);
}

void setup() {
  Serial.begin(115200);
  pinMode(MARK, OUTPUT);
  digitalWrite(MARK, LOW);
  delay(100);
  startMic();
}

void loop() {
  if (streaming) {
    (void)i2s.read();
    if (++samples == 800) {
      Serial.printf("end=%d\n", i2s.end());
      streaming = false;
      digitalWrite(MARK, LOW);
    }
    return;
  }
  if (restarts++ == 0) {
    delay(100);
    startMic();
  } else {
    delay(10);
  }
}
