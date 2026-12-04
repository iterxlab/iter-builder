/**
 * [INPUT]: Adafruit CCS811 Library 1.1.3, Uno Wire, nWAKE on D4 and nINT on D2.
 * [OUTPUT]: Two gas samples and data-ready interrupt levels on Serial.
 * [POS]: Firmware acceptance test for ams “CCS811 Ultra-Low Power Digital Gas Sensor
 * for Monitoring Indoor Air Quality”, DS000459 v1-06, “Modes of Operation” and
 * “Application Register Overview” (MEAS_MODE, ALG_RESULT_DATA, ENV_DATA).
 * [PROTOCOL]: The host changes the gas stimulus when it receives ready1.
 */
#include <Adafruit_CCS811.h>

Adafruit_CCS811 ccs;

bool printSample(const char *tag) {
  while (!ccs.available()) delay(5);
  int before = digitalRead(2);
  if (ccs.readData()) return false;
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(ccs.geteCO2());
  Serial.print(' ');
  Serial.println(ccs.getTVOC());
  Serial.print("int ");
  Serial.print(before);
  Serial.print(' ');
  Serial.println(digitalRead(2));
  return true;
}

void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT);
  digitalWrite(4, LOW);
  pinMode(2, INPUT_PULLUP);
  if (!ccs.begin(0x5A)) return;
  ccs.setDriveMode(CCS811_DRIVE_MODE_250MS);
  ccs.enableInterrupt();
  if (!printSample("v1")) return;
  Serial.println("ready1");
  if (!printSample("v2")) return;
  ccs.setEnvironmentalData(55.0, 24.5);
  Serial.println("W2M done");
}

void loop() {}
