// STM32duino Wire 经 Renode 的 I2C 控制器：官方 Sensirion SCD4x 与 Adafruit SHT4x 读数，最后一次设备模型 NACK 的数据字节交到固件（HAL 报 AF）。
// NACK 放在最后：STM32duino 3.0.0 的 HAL_I2C_ErrorCallback 在主机模式下也调 HAL_I2C_EnableListen_IT，HAL 留在 LISTEN，下一次主机传输要等 100 ms 超时（库自身行为，与仿真无关）
#include <Wire.h>
#include <SensirionI2cScd4x.h>
#include <Adafruit_SHT4x.h>

SensirionI2cScd4x scd;
Adafruit_SHT4x sht;

void setup() {
  Serial.begin(115200);
  Wire.begin();
  scd.begin(Wire, 0x62);
  Serial.print("start="); Serial.println(scd.startPeriodicMeasurement());
  Serial.print("sht="); Serial.println(sht.begin(&Wire));
  sensors_event_t humidity, temperature;
  sht.getEvent(&humidity, &temperature);
  Serial.print("sht t="); Serial.print(temperature.temperature, 2); Serial.print(" h="); Serial.println(humidity.relative_humidity, 2);
  delay(5100);
  bool ready = false;
  Serial.print("ready="); Serial.print(scd.getDataReadyStatus(ready)); Serial.print(" "); Serial.println(ready);
  uint16_t co2 = 0; float t = 0, h = 0;
  Serial.print("read="); Serial.print(scd.readMeasurement(co2, t, h)); Serial.print(" co2="); Serial.print(co2);
  Serial.print(" t="); Serial.print(t, 2); Serial.print(" h="); Serial.println(h, 2);
  // set_temperature_offset is not allowed during periodic measurement (SCD4x 3.6): the second command byte is NACKed
  Wire.beginTransmission(0x62);
  Wire.write(0x24); Wire.write(0x1d); Wire.write(0x00); Wire.write(0x00); Wire.write(0x81);
  Serial.print("nack="); Serial.println(Wire.endTransmission());
  Serial.println("done");
}

void loop() {}
