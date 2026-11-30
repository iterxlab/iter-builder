// Adafruit MCP9600 Library 2.0.4 (+ Adafruit BusIO) against the mcp9600 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x67 (checks Device ID high byte 0x40, writes device config 0x80 = 0.25 °C cold junction, normal mode) and at 0x60 (absent);
// type K; readThermocouple() (TH) and readAmbient() (TC) after the first 18-bit conversion, then after the host changes both temperatures.
#include <Wire.h>
#include "Adafruit_MCP9600.h"

Adafruit_MCP9600 mcp;
Adafruit_MCP9600 absent;

void show(const char *tag) {
  Serial.print(tag); Serial.print(' '); Serial.print(mcp.readThermocouple(), 4); Serial.print(' '); Serial.println(mcp.readAmbient(), 4);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.print(mcp.begin(0x67)); Serial.print(' '); Serial.println(absent.begin(0x60));
  mcp.setThermocoupleType(MCP9600_TYPE_K);
  Serial.print("type "); Serial.println(mcp.getThermocoupleType());
  delay(400);
  show("a");
  Serial.println("ready1"); delay(20);
  delay(700);
  show("b");
  Serial.println("DP done");
}

void loop() {}
