/*
 * [INPUT]: a Nextion / TJC screen on the UNO hardware Serial (D0/D1) at 9600 driven by EasyNextionLibrary 1.0.6; the HMI project has t0 (text),
 *          n0 (number) and button b0 whose release event code is "printh 23 02 54 01" (EasyNextion trigger 1).
 * [OUTPUT]: on start: t0.txt = "Ready" and n0.val = the value read back (get n0.val) + 1; each b0 touch runs trigger1(): toggles the D13 LED
 *           and writes t0.txt = "ON" / "OFF". Everything observable is the screen's state and the LED (Serial is the screen's port).
 * [POS]: Real firmware fixture for serial-hmi.firmware.test.mjs.
 */
#include "EasyNextionLibrary.h"

EasyNex screen(Serial);
bool on = false;

void setup() {
  pinMode(13, OUTPUT);
  screen.begin(9600);
  delay(100);
  screen.writeStr("t0.txt", "Ready");
  uint32_t n = screen.readNumber("n0.val");
  screen.writeNum("n0.val", n + 1);
}

void loop() {
  screen.NextionListen();
}

void trigger1() {
  on = !on;
  digitalWrite(13, on ? HIGH : LOW);
  screen.writeStr("t0.txt", on ? "ON" : "OFF");
}
