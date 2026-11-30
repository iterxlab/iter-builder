// 固件自己开热点 + ESPAsyncWebServer：GET /api/set?state=1 拉高 GPIO5
#include <WiFi.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>
AsyncWebServer server(80);
void setup() {
  Serial.begin(115200);
  pinMode(5, OUTPUT);
  digitalWrite(5, LOW);
  WiFi.mode(WIFI_AP);
  WiFi.softAP("iterb-async", "async-pass");
  server.on("/api/set", HTTP_GET, [](AsyncWebServerRequest *req) {
    int on = req->hasParam("state") && req->getParam("state")->value().toInt() ? 1 : 0;
    digitalWrite(5, on);
    req->send(200, "text/plain", on ? "on" : "off");
  });
  server.begin();
  Serial.println("listening");
}
void loop() { delay(10); }
