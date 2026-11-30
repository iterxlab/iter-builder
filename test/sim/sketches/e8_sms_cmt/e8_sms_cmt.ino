/*
 * [INPUT]: a SIM800 on UNO SoftwareSerial (RX D2, TX D3) at 9600, no library: text mode (AT+CMGF=1) and AT+CNMI=2,2,0,0,0, so each SMS
 *          arrives as an unsolicited "+CMT: <header>" line followed by the text line, the way most SIM800 relay / LED tutorials read it.
 * [OUTPUT]: "ready" once set up, "cmt <header>" and "led <0|1>" per SMS: "ON" lights the LED on D13, "OFF" clears it; "SMS done" after OFF.
 * [POS]: Real firmware fixture for at-modem.firmware.test.mjs (direct +CMT delivery).
 */
#include <SoftwareSerial.h>

SoftwareSerial sim(2, 3);
const int LED = 13;
String line;
bool body = false;

/* Sends one command and forwards whatever the modem answers within ms to the monitor. */
void command(const char *cmd, unsigned long ms) {
  sim.println(cmd);
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (sim.available()) Serial.write(sim.read());
  }
}

void handle(const String &text) {
  if (text.startsWith("+CMT:")) {
    Serial.print("cmt "); Serial.println(text);
    body = true;
    return;
  }
  if (!body) return;
  body = false;
  if (text == "ON") digitalWrite(LED, HIGH);
  else if (text == "OFF") digitalWrite(LED, LOW);
  Serial.print("led "); Serial.println(digitalRead(LED));
  if (text == "OFF") Serial.println("SMS done");
}

void setup() {
  pinMode(LED, OUTPUT);
  Serial.begin(115200);
  sim.begin(9600);
  delay(3500);
  command("AT", 500);
  command("AT+CMGF=1", 500);
  command("AT+CNMI=2,2,0,0,0", 500);
  Serial.println();
  Serial.println("ready");
}

void loop() {
  while (sim.available()) {
    char c = sim.read();
    if (c == '\n') {
      line.trim();
      if (line.length()) handle(line);
      line = "";
    } else {
      line += c;
    }
  }
}
