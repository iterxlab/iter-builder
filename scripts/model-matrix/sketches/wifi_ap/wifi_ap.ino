// model-matrix: arduino-esp32 WiFi + HTTPClient — examples/HTTPClient/BasicHttpClient core calls (GET, then POST).
#include "mm_pins.h"
#include <WiFi.h>
#include <HTTPClient.h>
void request(const char *tag, const char *url, const char *post) {
  HTTPClient http;
  if (!http.begin(url)) { MM_FAIL("http.begin"); return; }
  int code = post ? (http.addHeader("Content-Type", "application/x-www-form-urlencoded"), http.POST(post)) : http.GET();
  String body = code > 0 ? http.getString() : String("-");
  http.end();
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(code); Serial.print(' '); Serial.println(body);
}
void setup() {
  MM_BEGIN();
  WiFi.mode(WIFI_STA);
  WiFi.begin("iterb", "iterb-password");
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 12000) delay(50);
  if (WiFi.status() != WL_CONNECTED) { MM_FAIL("wifi"); return; }
  request("first", "http://device.lan/value", nullptr);
  request("second", "http://device.lan/log", "mm=1");
  MM_DONE();
}
void loop() {}
