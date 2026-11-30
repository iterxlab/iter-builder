// 固件自己开热点（软 AP）并在上面跑 WebServer：连上热点的电脑发 GET /api/set?state=1 拉高 GPIO5
#include <WiFi.h>
#include <WebServer.h>

const int OUT_PIN = 5;
WebServer server(80);

void handleSet() {
  int on = server.arg("state").toInt() ? 1 : 0;
  digitalWrite(OUT_PIN, on);
  server.send(200, "text/plain", on ? "on" : "off");
}

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, OUTPUT);
  digitalWrite(OUT_PIN, LOW);
  WiFi.mode(WIFI_AP);
  WiFi.softAP("iterb-device", "device-pass");
  Serial.print("ap="); Serial.println(WiFi.softAPIP());
  server.on("/api/set", handleSet);
  server.begin();
  Serial.println("listening");
}

void loop() {
  server.handleClient();
  delay(2);
}
