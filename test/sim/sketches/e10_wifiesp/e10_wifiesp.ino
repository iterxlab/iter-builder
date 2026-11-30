/*
 * [INPUT]: an ESP-01 (ESP8266 Non-OS AT firmware) on UNO SoftwareSerial (RX D2, TX D3) at 9600, driven by WiFiEsp 2.2.2; the circuit's wifi-ap
 *          "lab" / "secret-pw" with an HTTP host behind the name api.lan.
 * [OUTPUT]: "init <status>" after WiFi.init (WiFiEsp enum: 3 = WL_DISCONNECTED before joining), "join <status>" (1 = WL_CONNECTED), "ip <a.b.c.d>",
 *           "connect <0|1>", then the HTTP response body line "body <text>" and "closed" when the host closes; "WIFI done" at the end.
 * [POS]: Real firmware fixture for esp-at.firmware.test.mjs (TCP client through the virtual LAN).
 */
#include <SoftwareSerial.h>
#include <WiFiEsp.h>

SoftwareSerial esp(2, 3);
WiFiEspClient client;

void setup() {
  Serial.begin(115200);
  esp.begin(9600);
  WiFi.init(&esp);
  Serial.print("init "); Serial.println(WiFi.status());
  int joined = WiFi.begin("lab", "secret-pw");
  Serial.print("join "); Serial.println(joined);
  Serial.print("ip "); Serial.println(WiFi.localIP());
  int ok = client.connect("api.lan", 80);
  Serial.print("connect "); Serial.println(ok);
  if (ok) {
    client.println("GET /v HTTP/1.1");
    client.println("Host: api.lan");
    client.println("Connection: close");
    client.println();
  }
}

String response;
bool reported = false;

void loop() {
  while (client.available()) response += (char)client.read();
  if (!reported && response.length() && !client.connected()) {
    int at = response.indexOf("\r\n\r\n");
    Serial.print("body "); Serial.println(at >= 0 ? response.substring(at + 4) : response);
    Serial.println("closed");
    Serial.println("WIFI done");
    reported = true;
  }
}
