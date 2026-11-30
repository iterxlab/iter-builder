// 联网类固件的常见形状：连 Wi-Fi、configTime 校时、按域名发 HTTP、再试一次 HTTPS；时间与应答都来自虚拟局域网
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <time.h>

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
}

void report() {
  Serial.print("ip="); Serial.println(WiFi.localIP());
  configTime(8 * 3600, 0, "pool.ntp.org", "time.nist.gov");
  struct tm now;
  if (getLocalTime(&now, 8000)) Serial.println(&now, "time=%Y-%m-%d %H:%M:%S");
  else Serial.println("time=none");
  WiFiClient client;
  if (client.connect("device.lan", 80)) {
    client.print("GET /weather HTTP/1.1\r\nHost: device.lan\r\nConnection: close\r\n\r\n");
    unsigned long start = millis();
    String body;
    while (millis() - start < 2000 && (client.connected() || client.available())) {
      while (client.available()) body += (char)client.read();
      delay(1);
    }
    Serial.print("http="); Serial.println(body.substring(body.indexOf("\r\n\r\n") + 4));
  } else { Serial.println("http=connect-fail"); }
  WiFiClientSecure secure;
  secure.setInsecure();
  Serial.print("tls="); Serial.println(secure.connect("api.weather.lan", 443) ? "connected" : "fail");
  Serial.println("done");
}

void loop() {
  static bool ran = false;
  if (!ran && WiFi.status() == WL_CONNECTED) { ran = true; report(); }
  delay(20);
}
