// 第二批描述文件设备：手写 Wire 按数据手册的事务读 SHT4x（一字节命令，测完前读头 NACK）、HDC1080（写指针触发）、ADS1115（单次 OS）、
// INA3221（ID 与分流电压）、ADXL345（DEVID、Measure、六字节连读），读出的原始字节原样打印成十六进制
#include <Wire.h>

static void hex(uint32_t v) { if (v < 0x10) Serial.print('0'); Serial.print(v, HEX); }

static int readN(uint8_t addr, uint8_t *buf, uint8_t n) {
  uint8_t got = Wire.requestFrom(addr, n);
  for (uint8_t i = 0; i < got; i++) buf[i] = Wire.read();
  return got;
}

static void cmd(uint8_t addr, const uint8_t *bytes, uint8_t n) {
  Wire.beginTransmission(addr);
  Wire.write(bytes, n);
  Wire.endTransmission();
}

static uint16_t reg16(uint8_t addr, uint8_t reg) {
  cmd(addr, &reg, 1);
  uint8_t b[2] = {0, 0};
  if (readN(addr, b, 2) != 2) return 0xdead;
  return (uint16_t(b[0]) << 8) | b[1];
}

static void dump(const char *tag, const uint8_t *b, int n) {
  Serial.print(tag); Serial.print('=');
  for (int i = 0; i < n; i++) hex(b[i]);
  Serial.println();
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  delay(20);
  uint8_t b[6];

  // SHT4x：0xFD 高重复性，8.3 ms 内读头 NACK
  const uint8_t fd = 0xFD;
  cmd(0x44, &fd, 1);
  Serial.print("sht-early="); Serial.println(readN(0x44, b, 6));
  delay(10);
  dump("sht", b, readN(0x44, b, 6));

  // HDC1080：ID，写指针 00h 触发温湿度，读 NACK 直到两项完成，再连读 4 字节
  Serial.print("hdc-id="); hex(reg16(0x40, 0xFE)); hex(reg16(0x40, 0xFF)); Serial.println();
  const uint8_t p0 = 0x00;
  cmd(0x40, &p0, 1);
  Serial.print("hdc-early="); Serial.println(readN(0x40, b, 4));
  delay(15);
  dump("hdc", b, readN(0x40, b, 4));

  // ADS1115：配置上电值，单次 AIN0−GND ±4.096 V 860 SPS
  Serial.print("ads-cfg="); hex(reg16(0x48, 0x01)); Serial.println();
  const uint8_t cfg[3] = {0x01, 0xC3, 0xE3};
  cmd(0x48, cfg, 3);
  delay(3);
  Serial.print("ads="); hex(reg16(0x48, 0x00)); Serial.println();

  // INA3221：厂商/芯片 ID，默认连续模式一轮 6.6 ms 后的通道 1 分流与总线
  Serial.print("ina-id="); hex(reg16(0x41, 0xFE)); hex(reg16(0x41, 0xFF)); Serial.println();
  delay(10);
  Serial.print("ina="); hex(reg16(0x41, 0x01)); hex(reg16(0x41, 0x02)); Serial.println();

  // ADXL345：DEVID，全分辨率 ±16 g，Measure，100 Hz 下首个数据后六字节连读
  const uint8_t devid = 0x00;
  cmd(0x53, &devid, 1);
  readN(0x53, b, 1);
  Serial.print("adxl-id="); hex(b[0]); Serial.println();
  const uint8_t fmt[2] = {0x31, 0x0B}, pwr[2] = {0x2D, 0x08};
  cmd(0x53, fmt, 2);
  cmd(0x53, pwr, 2);
  delay(15);
  const uint8_t data = 0x32;
  cmd(0x53, &data, 1);
  dump("adxl", b, readN(0x53, b, 6));
  Serial.println("done");
}

void loop() { delay(10); }
