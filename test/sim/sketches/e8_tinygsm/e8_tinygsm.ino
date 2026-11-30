/*
 * [INPUT]: TinyGSM 0.12.0 (TINY_GSM_MODEM_SIM800) on UNO SoftwareSerial (RX D2, TX D3) at 9600: modem init, SIM status, waitForNetwork, CSQ,
 *          sendSMS, then raw AT for the incoming-message indication (+CNMI=2,1 → +CMTI) and +CMGR, and an incoming call answered with callAnswer().
 * [OUTPUT]: one line per step with the library's result; every value comes from the modem over UART.
 * [POS]: Real firmware fixture for at-modem.firmware.test.mjs.
 */
#define TINY_GSM_MODEM_SIM800
#include <TinyGsmClient.h>
#include <SoftwareSerial.h>

SoftwareSerial SerialAT(2, 3);
TinyGsm modem(SerialAT);

/* Reads modem lines until one starts with prefix (or ms passes); returns the line. */
String waitLine(const char *prefix, unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (!SerialAT.available()) continue;
    String line = SerialAT.readStringUntil('\n');
    line.trim();
    if (line.startsWith(prefix)) return line;
  }
  return "";
}

void setup() {
  Serial.begin(115200);
  SerialAT.begin(9600);
  unsigned long start = millis();
  bool ok = modem.init();
  Serial.print("init "); Serial.print(ok); Serial.print(' '); Serial.println(millis() - start >= 3000);
  Serial.print("sim "); Serial.println(modem.getSimStatus());
  Serial.println("registering");
  Serial.print("network "); Serial.println(modem.waitForNetwork(20000L));
  Serial.print("csq "); Serial.println(modem.getSignalQuality());
  Serial.print("sms "); Serial.println(modem.sendSMS("+8613800000000", "Door open"));
  modem.sendAT(GF("+CNMI=2,1,0,0,0"));
  Serial.print("cnmi "); Serial.println(modem.waitResponse());
  Serial.println("waiting sms");
  String cmti = waitLine("+CMTI:", 5000);
  Serial.print("got "); Serial.println(cmti);
  modem.sendAT(GF("+CMGR=1"));
  if (modem.waitResponse(2000L, GF("+CMGR:")) == 1) {
    String header = SerialAT.readStringUntil('\n');
    String body = SerialAT.readStringUntil('\n');
    body.trim();
    modem.waitResponse();
    Serial.print("body "); Serial.println(body);
  }
  modem.sendAT(GF("+CLIP=1"));
  modem.waitResponse();
  Serial.println("waiting call");
  Serial.print("ring "); Serial.println(waitLine("+CLIP:", 10000));
  Serial.print("answer "); Serial.println(modem.callAnswer());
  Serial.print("hangup "); Serial.println(modem.callHangup());
  Serial.println("GSM done");
}

void loop() {}
