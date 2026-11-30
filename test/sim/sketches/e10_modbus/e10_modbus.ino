/*
 * [INPUT]: a MAX485 module on UNO SoftwareSerial (RO -> D2, DI <- D3) at 9600, DE and /RE both driven by D4, driven by ModbusMaster 2.0.1
 *          (preTransmission raises D4, postTransmission drops it after the frame); a Modbus RTU slave at address 7 on the bus.
 * [OUTPUT]: "read <result> <r0> <r1>" for holding registers 0..1, "write <result>" for writing 0x2A to register 1, "again <result> <r1>",
 *           then "MODBUS done". result 0 = ku8MBSuccess.
 * [POS]: Real firmware fixture for transceiver.firmware.test.mjs.
 */
#include <SoftwareSerial.h>
#include <ModbusMaster.h>

SoftwareSerial bus(2, 3);
ModbusMaster node;
const int DE_RE = 4;

void preTransmission() { digitalWrite(DE_RE, HIGH); }
void postTransmission() { digitalWrite(DE_RE, LOW); }

void setup() {
  Serial.begin(115200);
  pinMode(DE_RE, OUTPUT);
  digitalWrite(DE_RE, LOW);
  bus.begin(9600);
  node.begin(7, bus);
  node.preTransmission(preTransmission);
  node.postTransmission(postTransmission);
  uint8_t r = node.readHoldingRegisters(0, 2);
  Serial.print("read "); Serial.print(r); Serial.print(' ');
  Serial.print(node.getResponseBuffer(0)); Serial.print(' '); Serial.println(node.getResponseBuffer(1));
  r = node.writeSingleRegister(1, 0x2A);
  Serial.print("write "); Serial.println(r);
  r = node.readHoldingRegisters(1, 1);
  Serial.print("again "); Serial.print(r); Serial.print(' '); Serial.println(node.getResponseBuffer(0));
  Serial.println("MODBUS done");
}

void loop() {}
