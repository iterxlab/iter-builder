// model-matrix: WifWaf MH-Z19 1.5.4 — examples/BasicUsage core calls (9600 on RX1/TX1).
#include "mm_pins.h"
#include <MHZ19.h>
MM_UART_DECLARE();
MHZ19 co2;
void setup() {
  MM_BEGIN();
  MM_UART_BEGIN(9600);
  co2.begin(mmPort);
  co2.autoCalibration(false);
  co2.setRange(2000);
  delay(50);
  int limited = co2.getCO2(false);
  Serial.print("MM first "); Serial.println(limited);
  int unlimited = co2.getCO2();
  byte err = co2.errorCode;
  Serial.print("MM unlim "); Serial.println(unlimited);
  Serial.print("MM unlimerr "); Serial.println(err);  // diagnostic only (1 = RESULT_OK)
  delay(200);
  int second = co2.getCO2(false);
  Serial.print("MM second "); Serial.println(second);
  MM_DONE();
}
void loop() {}
