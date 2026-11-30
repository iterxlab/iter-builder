// E10 mcp2515: mcp_can 1.5.1 (coryjfowler) on an 8 MHz MCP2515 module, INT on D2.
// 500 kbit/s, RXB0 takes standard IDs 0x100/0x101 (mask on all 11 bits), RXB1 takes extended 0x18DAF110.
// Sends one standard and one extended frame, prints the frames the host injects (one is filtered out),
// then switches to loopback and reads its own frame back.
#include <SPI.h>
#include <mcp_can.h>

MCP_CAN CAN0(10);
const int INT_PIN = 2;

static void printFrame(const char *tag) {
  unsigned long id; byte len; byte buf[8];
  byte r = CAN0.readMsgBuf(&id, &len, buf);
  Serial.print(tag); Serial.print(' '); Serial.print(r); Serial.print(' ');
  Serial.print(id, HEX); Serial.print(' '); Serial.print(len);
  for (byte i = 0; i < len; i++) { Serial.print(' '); if (buf[i] < 16) Serial.print('0'); Serial.print(buf[i], HEX); }
  Serial.println();
}

static bool waitInt(unsigned long ms) {
  unsigned long start = millis();
  while (digitalRead(INT_PIN) == HIGH) if (millis() - start > ms) return false;
  return true;
}

void setup() {
  Serial.begin(115200);
  pinMode(INT_PIN, INPUT);
  Serial.print("begin "); Serial.println(CAN0.begin(MCP_STDEXT, CAN_500KBPS, MCP_8MHZ));
  CAN0.init_Mask(0, 0, 0x07FF0000);
  CAN0.init_Filt(0, 0, 0x01000000);
  CAN0.init_Filt(1, 0, 0x01010000);
  CAN0.init_Mask(1, 1, 0x1FFFFFFF);
  for (byte f = 2; f < 6; f++) CAN0.init_Filt(f, 1, 0x18DAF110);
  Serial.print("mode "); Serial.println(CAN0.setMode(MCP_NORMAL));
  byte a[3] = {0x11, 0x22, 0x33};
  byte b[8] = {0x02, 0x01, 0x0D, 0, 0, 0, 0, 0};
  Serial.print("sent "); Serial.println(CAN0.sendMsgBuf(0x123, 0, 3, a));
  Serial.print("sent "); Serial.println(CAN0.sendMsgBuf(0x18DB33F1, 1, 8, b));
  Serial.print("int "); Serial.println(digitalRead(INT_PIN));
  Serial.println("ready1");
  for (byte n = 0; n < 2; n++) {
    if (!waitInt(500)) { Serial.println("rx timeout"); break; }
    printFrame("rx");
  }
  delay(20);
  Serial.print("left "); Serial.println(CAN0.checkReceive());
  Serial.print("int "); Serial.println(digitalRead(INT_PIN));
  Serial.print("mode "); Serial.println(CAN0.setMode(MCP_LOOPBACK));
  byte c[1] = {0x7E};
  Serial.print("sent "); Serial.println(CAN0.sendMsgBuf(0x101, 0, 1, c));
  if (waitInt(100)) printFrame("lb"); else Serial.println("lb timeout");
  Serial.println("CAN done");
}

void loop() {}
