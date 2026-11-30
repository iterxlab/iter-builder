// 描述文件设备：真实库 Adafruit SHT31（16 位命令 + CRC-8 应答）与 claws BH1750（一字节操作码、MTreg、单次/连续模式），手写 Wire 读 TMP102（寄存器指针），读数原样打印
#include <Wire.h>
#include <Adafruit_SHT31.h>
#include <BH1750.h>

Adafruit_SHT31 sht;
BH1750 light;
int rounds = 0;

static uint16_t tmp102(uint8_t reg) {
  Wire.beginTransmission(0x48); Wire.write(reg); Wire.endTransmission();
  if (Wire.requestFrom(0x48, 2) != 2) return 0xdead;
  uint16_t hi = Wire.read();
  return (hi << 8) | Wire.read();
}

static void printLux(const char *tag) {
  Serial.print(tag); Serial.print('='); Serial.println(light.readLightLevel(), 3);
}

void setup() {
  Serial.begin(115200);
#if defined(ARDUINO_ARCH_ESP32)
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("sht="); Serial.println(sht.begin(0x44));
  Serial.print("status=0x"); Serial.println(sht.readStatus(), HEX);
  float t = 0, h = 0;
  Serial.print("both="); Serial.print(sht.readBoth(&t, &h));
  Serial.print(" t="); Serial.print(t, 4); Serial.print(" h="); Serial.println(h, 4);
  sht.heater(true);
  Serial.print("heater="); Serial.println(sht.isHeaterEnabled());
  sht.heater(false);
  Serial.print("heater="); Serial.println(sht.isHeaterEnabled());

  Serial.print("bh="); Serial.println(light.begin(BH1750::CONTINUOUS_HIGH_RES_MODE));
  delay(200);
  printLux("h");
  light.setMTreg(138);
  delay(300);
  printLux("mt138");
  light.setMTreg(69);
  light.configure(BH1750::ONE_TIME_HIGH_RES_MODE_2);
  delay(200);
  printLux("h2");
  light.configure(BH1750::ONE_TIME_LOW_RES_MODE);
  delay(30);
  printLux("l");
  light.configure(BH1750::CONTINUOUS_HIGH_RES_MODE);
  Serial.print("tmpcfg=0x"); Serial.println(tmp102(1), HEX);
  Serial.println("setup-done");
}

void loop() {
  if (rounds >= 8) { delay(10); return; }
  rounds++;
  delay(250);
  Serial.print("r"); Serial.print(rounds);
  Serial.print(" t="); Serial.print(sht.readTemperature(), 4);
  Serial.print(" h="); Serial.print(sht.readHumidity(), 4);
  Serial.print(" lux="); Serial.print(light.readLightLevel(), 3);
  Serial.print(" tmp=0x"); Serial.println(tmp102(0), HEX);
}
