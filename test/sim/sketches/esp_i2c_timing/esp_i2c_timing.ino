// ESP32 族 I2C 事务的固件时间：替身让每次事务占用它在线上的时长（SCL 周期数 / Wire 设的总线时钟），主机往返本身不计入；
// 应答状态与读回数据仍来自主机设备模型（0x3C 有屏应答、0x50 没人、TMP102 在 0x48 读温度寄存器）
#include <Wire.h>

static uint32_t timed(uint8_t *status, uint8_t addr, uint8_t n) {
  uint32_t t0 = micros();
  Wire.beginTransmission(addr);
  for (uint8_t i = 0; i < n; i++) Wire.write(i == 0 ? 0x40 : 0x00);
  *status = Wire.endTransmission();
  return micros() - t0;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(8, 9);
  delay(100);
  uint8_t st = 0;
  Wire.setClock(100000);
  uint32_t probe = timed(&st, 0x3C, 0);
  Serial.printf("probe100 us=%lu st=%u\n", (unsigned long)probe, st);
  uint32_t nack = timed(&st, 0x50, 0);
  Serial.printf("nack100 us=%lu st=%u\n", (unsigned long)nack, st);
  Wire.setClock(400000);
  uint32_t data = timed(&st, 0x3C, 32);
  Serial.printf("write400 us=%lu st=%u\n", (unsigned long)data, st);
  uint32_t t0 = micros();
  Wire.beginTransmission(0x48);
  Wire.write(0x00);
  uint8_t ptr = Wire.endTransmission(false);
  uint8_t got = Wire.requestFrom(0x48, 2);
  uint32_t read = micros() - t0;
  uint8_t hi = Wire.read(), lo = Wire.read();
  Serial.printf("read400 us=%lu st=%u got=%u raw=%02x%02x\n", (unsigned long)read, ptr, got, hi, lo);
  Serial.println("done");
}

void loop() {}
