// model-matrix: LiquidCrystal I2C 1.1.2 — examples/HelloWorld core calls (PCF8574 backpack at 0x27).
#include "mm_pins.h"
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
LiquidCrystal_I2C lcd(0x27, 16, 2);
void setup() {
  MM_BEGIN();
  lcd.init();
  lcd.backlight();
  lcd.print("hello, MM");
  lcd.setCursor(0, 1);
  lcd.print(42);
  delay(20);
  Serial.println("MM printed");
  lcd.noBacklight();
  delay(20);
  MM_DONE();
}
void loop() {}
