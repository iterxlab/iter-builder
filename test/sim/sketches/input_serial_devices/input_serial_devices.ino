/*
 * [INPUT]: Mega 2560: I2C on D20/D21, SPI on D50-D53, Serial1 (D18/D19), Serial2 (D16/D17), Serial3 (D14/D15), SoftwareSerial TX on D11, encoder on D2/D3, A0/A1; Arduino core APIs only.
 * [OUTPUT]: One line per device with the values read from it, then "input done".
 * [POS]: Real firmware fixture for input-serial-devices.firmware.test.mjs.
 */
#include <SPI.h>
#include <SoftwareSerial.h>
#include <Wire.h>

static const uint8_t FLOW_CS = 53, ENC_A = 2, ENC_B = 3;

/* Counts forward (A leads B) and backward steps for half a second by polling both lines. */
static void readEncoder() {
  static const int8_t STEP[16] = {0, 1, -1, 0, -1, 0, 0, 1, 1, 0, 0, -1, 0, -1, 1, 0}; // (old BA << 2) | new BA
  uint8_t old = digitalRead(ENC_B) << 1 | digitalRead(ENC_A);
  int steps = 0;
  uint32_t start = millis();
  while (millis() - start < 500) {
    uint8_t now = digitalRead(ENC_B) << 1 | digitalRead(ENC_A);
    steps += STEP[old << 2 | now];
    old = now;
  }
  Serial.print("wheel "); Serial.println(steps);
}

static SoftwareSerial soft(10, 11); // RX, TX; only TX is wired

static uint8_t readBlock(uint8_t address, uint8_t reg, uint8_t *data, uint8_t n) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  Wire.endTransmission();
  uint8_t got = Wire.requestFrom(address, n);
  for (uint8_t i = 0; i < got; i++) data[i] = Wire.read();
  return got;
}

static void printReply(HardwareSerial &port, const char *name, uint32_t waitMs) {
  Serial.print(name);
  uint32_t start = millis();
  while (millis() - start < waitMs) while (port.available()) { Serial.print(' '); Serial.print(port.read(), HEX); }
  Serial.println();
}

static uint8_t flowRead(uint8_t reg) {
  digitalWrite(FLOW_CS, LOW);
  SPI.transfer(reg);
  delayMicroseconds(50);
  uint8_t value = SPI.transfer(0);
  digitalWrite(FLOW_CS, HIGH);
  delayMicroseconds(200);
  return value;
}

void setup() {
  Serial.begin(115200);
  Serial1.begin(115200);
  Serial2.begin(9600);
  Serial3.begin(9600);
  soft.begin(9600);
  Wire.begin();
  pinMode(FLOW_CS, OUTPUT);
  digitalWrite(FLOW_CS, HIGH);
  SPI.begin();
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  delay(300);

  uint8_t data[6];
  if (readBlock(0x15, 0x01, data, 6) == 6) {
    Serial.print("touch "); Serial.print(data[1]); Serial.print(' ');
    Serial.print(((data[2] & 0x0f) << 8) | data[3]); Serial.print(' ');
    Serial.println(((data[4] & 0x0f) << 8) | data[5]);
  }
  if (readBlock(0x10, 0x00, data, 2) == 2) { Serial.print("luna "); Serial.println(data[0] | (data[1] << 8)); }
  Wire.beginTransmission(0x57); Wire.write(1); Wire.endTransmission();
  delay(150);
  Wire.requestFrom((uint8_t)0x57, (uint8_t)3);
  uint32_t um = 0;
  while (Wire.available()) um = (um << 8) | Wire.read();
  Serial.print("sonar "); Serial.println(um / 1000);
  Serial.print("flow "); Serial.print(flowRead(0x00), HEX); Serial.print(' '); Serial.println(flowRead(0x5f), HEX);
  Serial.print("line "); Serial.println(analogRead(A0) > analogRead(A1) ? "ok" : "bad");

  const uint8_t ping[] = {0xff, 0xff, 0x01, 0x02, 0x01, 0xfb};
  Serial1.write(ping, sizeof ping);
  printReply(Serial1, "servo", 10);
  const uint8_t move[] = {0xff, 0xff, 0x01, 0x09, 0x03, 0x2a, 0x00, 0x08, 0x00, 0x00, 0xe8, 0x03, 0xd5};
  Serial1.write(move, sizeof move);
  printReply(Serial1, "move", 10);
  soft.print("#2P1700T100D0\r\n");
  Serial2.print("#1P2000T100D0\r\n");
  printReply(Serial2, "board", 200);
  Serial3.write((uint8_t)0xa0);
  printReply(Serial3, "sonar-uart", 200);
  readEncoder();
  Serial.println("input done");
}

void loop() {}
