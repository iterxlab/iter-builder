// 真实 WiFi 库：连接 WPA2、DNS 解析、HTTP GET、UDP 回显，固件收到的都来自虚拟局域网
#include <WiFi.h>
#include <WiFiUdp.h>

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
}

void report() {
  Serial.print("ip="); Serial.println(WiFi.localIP());
  IPAddress addr;
  if (WiFi.hostByName("device.lan", addr)) { Serial.print("dns="); Serial.println(addr); }
  Serial.print("nx="); Serial.println(WiFi.hostByName("missing.lan", addr));
  WiFiClient client;
  if (client.connect(IPAddress(10, 0, 0, 5), 80)) {
    client.print("GET /hello HTTP/1.1\r\nHost: device.lan\r\nConnection: close\r\n\r\n");
    unsigned long start = millis();
    String body;
    while (millis() - start < 2000 && (client.connected() || client.available())) {
      while (client.available()) body += (char)client.read();
      delay(1);
    }
    Serial.print("http="); Serial.println(body.substring(body.indexOf("\r\n\r\n") + 4));
  } else { Serial.println("http=connect-fail"); }
  WiFiUDP udp;
  udp.begin(4000);
  udp.beginPacket(IPAddress(10, 0, 0, 5), 7777); udp.print("ping"); udp.endPacket();
  unsigned long start = millis();
  while (millis() - start < 1000) {
    if (udp.parsePacket()) { char b[8] = {0}; udp.read(b, 7); Serial.print("udp="); Serial.println(b); break; }
    delay(1);
  }
  Serial.println("done");
}

void loop() {
  static bool ran = false;
  if (!ran && WiFi.status() == WL_CONNECTED) { ran = true; report(); }
  delay(20);
}
