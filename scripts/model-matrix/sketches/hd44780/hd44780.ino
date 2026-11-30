// model-matrix: LiquidCrystal 1.0.7 — examples/HelloWorld + Cursor core calls (4-bit, RS=G0 E=G1 D4..D7=G2..G5).
#include "mm_pins.h"
#include <LiquidCrystal.h>
LiquidCrystal lcd(MM_G0, MM_G1, MM_G2, MM_G3, MM_G4, MM_G5);
void setup() {
  MM_BEGIN();
  lcd.begin(16, 2);
  lcd.print("hello, MM");
  lcd.setCursor(0, 1);
  lcd.print(42);
  lcd.print("  cursor");
  lcd.cursor();
  delay(20);
  Serial.println("MM printed");
  MM_DONE();
}
void loop() {}
