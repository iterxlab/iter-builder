/*
 * [INPUT]: an ESP-01 (ESP8266 Non-OS AT firmware) on UNO SoftwareSerial (RX D2, TX D3) at 9600, driven by WiFiEsp 2.2.2 as a web server on port 80;
 *          a computer on the circuit's wifi-ap LAN requests a page (wifi-ap "request" action).
 * [OUTPUT]: "serving <ip>" once listening, "request <first line>" per request, then a plain-text page "led on" and "served".
 * [POS]: Real firmware fixture for esp-at.firmware.test.mjs (TCP server: AT+CIPSERVER, <id>,CONNECT, +IPD, CIPSEND, CIPCLOSE).
 */
#include <SoftwareSerial.h>
#include <WiFiEsp.h>

SoftwareSerial esp(2, 3);
WiFiEspServer server(80);

void setup() {
  Serial.begin(115200);
  esp.begin(9600);
  WiFi.init(&esp);
  WiFi.begin("lab", "secret-pw");
  server.begin();
  Serial.print("serving "); Serial.println(WiFi.localIP());
}

void loop() {
  WiFiEspClient client = server.available();
  if (!client) return;
  String first;
  bool firstDone = false;
  String line;
  while (client.connected()) {
    if (!client.available()) continue;
    char c = client.read();
    if (c == '\n') {
      if (!firstDone) { first = line; firstDone = true; }
      if (line.length() == 0) break;
      line = "";
    } else if (c != '\r') line += c;
  }
  Serial.print("request "); Serial.println(first);
  client.print("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nled on");
  client.stop();
  Serial.println("served");
}
