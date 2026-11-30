// 真实库：LiquidCrystal 四线并口 + LiquidCrystal_I2C 背板，两块字符屏同时写
#include <LiquidCrystal.h>
#include <LiquidCrystal_I2C.h>
#include <Wire.h>

LiquidCrystal par(7, 6, 5, 4, 3, 2);
LiquidCrystal_I2C i2c(0x27, 16, 2);

void setup() {
  par.begin(16, 2);
  par.print("parallel");
  par.setCursor(3, 1);
  par.print("line2");
  i2c.init();
  i2c.backlight();
  i2c.print("over i2c");
  i2c.setCursor(0, 1);
  i2c.print("OK");
}

void loop() {}
