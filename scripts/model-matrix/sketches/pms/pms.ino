// model-matrix: fu-hsi PMS Library 1.1.0 — examples/Advanced core calls (passive mode, 9600 on RX1/TX1).
#include "mm_pins.h"
#include <PMS.h>
MM_UART_DECLARE();
PMS pms(mmPort);
PMS::DATA data;
bool sample(const char *tag) {
  while (mmPort.available()) mmPort.read();
  pms.requestRead();
  if (!pms.readUntil(data, 2000)) { MM_FAIL("no frame"); return false; }
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(data.PM_SP_UG_1_0); Serial.print(' '); Serial.print(data.PM_SP_UG_2_5); Serial.print(' '); Serial.print(data.PM_SP_UG_10_0); Serial.print(' ');
  Serial.print(data.PM_AE_UG_1_0); Serial.print(' '); Serial.print(data.PM_AE_UG_2_5); Serial.print(' '); Serial.println(data.PM_AE_UG_10_0);
  return true;
}
void setup() {
  MM_BEGIN();
  MM_UART_BEGIN(9600);
  pms.passiveMode();
  delay(100);
  if (!sample("first")) return;
  delay(200);
  if (!sample("second")) return;
  pms.sleep();
  delay(100);
  MM_DONE();
}
void loop() {}
