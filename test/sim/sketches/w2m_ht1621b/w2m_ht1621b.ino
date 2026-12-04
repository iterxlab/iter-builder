/**
 * [INPUT]: HT1621@2.1.2 on an Arduino Uno. Holtek “HT1621/1621G — RAM Mapping
 * 32×4 LCD Controller for I/O MCU”, Rev. 3.30, Timing Diagrams and Command Summary.
 * [OUTPUT]: Two six-digit RAM patterns and serial markers for display power transitions.
 * [POS]: Firmware fixture for test/sim/w2m-ht1621b.test.mjs.
 * [PROTOCOL]: CS on D10, WR on D11, DATA on D12.
 */
#include <HT1621.h>

HT1621 lcd;

void setup() {
  Serial.begin(115200);
  lcd.begin(10, 11, 12);
  lcd.clear();
  lcd.print(123456L);
  Serial.println("stage1");
  Serial.flush();
  delay(10);

  lcd.print(987654L);
  lcd.noDisplay();
  Serial.println("display off");
  Serial.flush();
  delay(10);
  lcd.display();
  Serial.println("W2M done");
}

void loop() {}
