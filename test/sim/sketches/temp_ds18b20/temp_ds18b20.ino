// OneWire + DallasTemperature 读一条总线上的两只 DS18B20：搜索计数、按地址读上电暂存器原值（转换前 85 °C），
// 不阻塞地发起转换并轮询完成，再按地址分别读温度。引脚由编译属性 ITERB_DQ 给出（默认 4）。
#include <OneWire.h>
#include <DallasTemperature.h>

#ifndef ITERB_DQ
#define ITERB_DQ 4
#endif

OneWire wire(ITERB_DQ);
DallasTemperature sensors(&wire);

void printAddress(const DeviceAddress a) {
  for (uint8_t i = 0; i < 8; i++) { if (a[i] < 16) Serial.print('0'); Serial.print(a[i], HEX); }
}

void setup() {
  Serial.begin(115200);
  sensors.begin();
  uint8_t n = sensors.getDeviceCount();
  Serial.print("count="); Serial.println(n);
  DeviceAddress a;
  for (uint8_t i = 0; i < n; i++) {
    if (!sensors.getAddress(a, i)) { Serial.println("addr-missing"); continue; }
    Serial.print("addr"); Serial.print(i); Serial.print('='); printAddress(a); Serial.println();
    // 上电暂存器：温度寄存器 0550h（+85 °C）；DallasTemperature 4.x 认出这个上电值，getTempC 返回断开标记而不是 85
    uint8_t pad[9];
    sensors.readScratchPad(a, pad);
    Serial.print("boot"); Serial.print(i); Serial.print("-raw="); Serial.print(pad[1], HEX); Serial.print(','); Serial.print(pad[0], HEX);
    Serial.print(" boot"); Serial.print(i); Serial.print('='); Serial.println(sensors.getTempC(a), 2);
  }
  sensors.setWaitForConversion(false);
  unsigned long t0 = millis();
  sensors.requestTemperatures();
  while (!sensors.isConversionComplete()) delay(10);
  Serial.print("conv-ms="); Serial.println(millis() - t0);
  for (uint8_t i = 0; i < n; i++) {
    if (!sensors.getAddress(a, i)) continue;
    Serial.print("t"); Serial.print(i); Serial.print('='); Serial.println(sensors.getTempC(a), 2);
  }
  Serial.println("DONE");
}

void loop() {}
