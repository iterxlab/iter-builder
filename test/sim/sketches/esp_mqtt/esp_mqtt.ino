// 物联网固件的常见形状：连 Wi-Fi，PubSubClient 连写死 IP 的 MQTT broker（1883），再往一个没人听的 UDP 端口发一包；虚拟局域网里没有 broker
#include <WiFi.h>
#include <WiFiUdp.h>
#include <PubSubClient.h>

WiFiClient net;
PubSubClient mqtt(net);

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
  mqtt.setServer(IPAddress(10, 0, 0, 7), 1883);
  mqtt.setSocketTimeout(2);  // 缺省 15 s 等 CONNACK；仿真里缩短，结论不变
}

void report() {
  Serial.print("ip="); Serial.println(WiFi.localIP());
  Serial.print("mqtt="); Serial.println(mqtt.connect("esp-sensor-01") ? "connected" : "fail");
  Serial.print("state="); Serial.println(mqtt.state());
  WiFiUDP udp;
  udp.begin(4000);
  udp.beginPacket(IPAddress(10, 0, 0, 7), 1884); udp.print("hello"); udp.endPacket();
  Serial.println("done");
}

void loop() {
  static bool ran = false;
  if (!ran && WiFi.status() == WL_CONNECTED) { ran = true; report(); }
  delay(20);
}
