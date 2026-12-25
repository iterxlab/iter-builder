/*
 * [INPUT]: Classic ESP32, Serial1 and Serial2 opened with a TX pin only, at different rates.
 * [OUTPUT]: The same instruction on both UARTs back to back, then "tx done".
 * [POS]: Real firmware fixture for esp-uart-directions.firmware.test.mjs.
 */
void setup() {
  Serial.begin(115200);
  Serial1.begin(9600, SERIAL_8N1, -1, 17);
  Serial2.begin(115200, SERIAL_8N1, -1, 19);
  delay(50);
  Serial1.print("#1P1600T100D0\r\n");
  Serial2.print("#1P1600T100D0\r\n");
  delay(300);
  Serial.println("tx done");
}

void loop() { delay(10); }
