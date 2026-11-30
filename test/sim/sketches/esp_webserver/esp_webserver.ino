// 固件自己的 HTTP 服务器（Arduino WebServer）：局域网上的电脑发 GET /api/set?state=1 拉高 GPIO5、state=0 拉低；/api/state 带 Basic Auth 才回状态；POST /api/echo 回显正文
#include <WiFi.h>
#include <WebServer.h>

const int OUT_PIN = 5;
WebServer server(80);

void handleSet() {
  if (!server.hasArg("state")) { server.send(400, "text/plain", "missing state"); return; }
  int on = server.arg("state").toInt() ? 1 : 0;
  digitalWrite(OUT_PIN, on);
  server.send(200, "application/json", String("{\"state\":") + on + "}");
}

void handleState() {
  if (!server.authenticate("admin", "s3cret")) { server.requestAuthentication(); return; }
  server.sendHeader("X-Device", "iterb-test");
  server.send(200, "application/json", String("{\"state\":") + digitalRead(OUT_PIN) + "}");
}

void handleEcho() {
  server.send(200, "text/plain", server.arg("plain"));
}

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, OUTPUT);
  digitalWrite(OUT_PIN, LOW);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
  while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.print("ip="); Serial.println(WiFi.localIP());
  server.on("/api/set", handleSet);
  server.on("/api/state", handleState);
  server.on("/api/echo", HTTP_POST, handleEcho);
  server.begin();
  Serial.println("listening");
}

void loop() {
  server.handleClient();
  delay(2);
}
