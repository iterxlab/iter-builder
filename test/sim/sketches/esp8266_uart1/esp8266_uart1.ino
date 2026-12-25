/*
 * [INPUT]: ESP8266 UART1, which has a TX pin only (GPIO2).
 * [OUTPUT]: One serial-servo-board instruction on Serial1, then "uart1 done" on Serial.
 * [POS]: Real firmware fixture for esp-uart-directions.firmware.test.mjs.
 */
void setup() {
  Serial.begin(115200);
  Serial1.begin(9600);
  Serial1.print("#1P1600T100D0\r\n");
  delay(300);
  Serial.println("uart1 done");
}

void loop() { delay(10); }
