// ESP32 外设全家桶：按键输入、ADC、LEDC（舵机脉宽 + 占空比）、RMT 灯带、Wire 寄存器、SPI 彩屏命令、没有模型的 SPI 器件（spi-monitor 兜底，CS GPIO0，MODE3 读 ID）
#include <Adafruit_NeoPixel.h>
#include <SPI.h>
#include <Wire.h>

const int BTN = 4, LED = 5, PWM_PIN = 6, SERVO_PIN = 7, PIXEL_PIN = 3;
#if CONFIG_IDF_TARGET_ESP32
const int ADC_PIN = 32;
#elif CONFIG_IDF_TARGET_ESP32P4
const int ADC_PIN = 16;
#else
const int ADC_PIN = 1;
#endif
Adafruit_NeoPixel strip(2, PIXEL_PIN, NEO_GRB + NEO_KHZ800);

void setup() {
  Serial.begin(115200);
  pinMode(BTN, INPUT_PULLUP);
  pinMode(LED, OUTPUT);
  ledcAttach(PWM_PIN, 1000, 8);
  ledcWrite(PWM_PIN, 64);
  ledcAttach(SERVO_PIN, 50, 14);
  ledcWrite(SERVO_PIN, 1229);  // 1500us / 20000us x 2^14
  strip.begin();
  strip.setPixelColor(0, strip.Color(9, 8, 7));
  strip.setPixelColor(1, strip.Color(100, 0, 200));
  strip.show();
  Wire.begin(8, 9);
  Wire.beginTransmission(0x68); Wire.write(0x75); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  Serial.print("who="); Serial.println(Wire.read(), HEX);
  Wire.beginTransmission(0x21); Serial.print("ack21="); Serial.println(Wire.endTransmission());
  // with data the IDF master transmit fails with ESP_ERR_INVALID_STATE: Arduino-ESP32 3.x reports 4, not 2
  Wire.beginTransmission(0x21); Wire.write(0x00); Serial.print("ack21w="); Serial.println(Wire.endTransmission());
  Serial.print("mv="); Serial.println(analogReadMilliVolts(ADC_PIN));
  SPI.begin(10, 2, 11, -1);
  pinMode(12, OUTPUT); pinMode(13, OUTPUT); digitalWrite(12, HIGH);
  pinMode(0, OUTPUT); digitalWrite(0, HIGH);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(12, LOW);
  digitalWrite(13, LOW); SPI.transfer(0x29);                      // DISPON
  digitalWrite(12, HIGH);
  SPI.endTransaction();
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(0, LOW);
  SPI.transfer(0x9F);
  uint8_t id = SPI.transfer(0x00);
  digitalWrite(0, HIGH);
  SPI.endTransaction();
  Serial.print("spiid="); Serial.println(id, HEX);
  Serial.println("ready");
}

void loop() {
  digitalWrite(LED, digitalRead(BTN) == LOW ? HIGH : LOW);
  if (Serial.available()) { Serial.print("echo:"); Serial.println((char)Serial.read()); }
  delay(2);
}
