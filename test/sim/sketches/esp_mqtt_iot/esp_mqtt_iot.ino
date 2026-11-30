// 物联网固件的常见形状：连 Wi-Fi，PubSubClient 按域名连 broker（带用户名口令与遗嘱），订阅命令主题，
// 定时发遥测，收到命令就切 GPIO5，并把新状态发回去；虚拟局域网声明了 broker，这些都由真实的 MQTT 3.1.1 往返完成
#include <WiFi.h>
#include <PubSubClient.h>

const int RELAY = 5;
WiFiClient net;
PubSubClient mqtt(net);
unsigned long lastTelemetry = 0;
int sent = 0;
int relay = 0;

void onMessage(char* topic, byte* payload, unsigned int length) {
  String body;
  for (unsigned int i = 0; i < length; i++) body += (char)payload[i];
  Serial.print("cmd="); Serial.println(body);
  if (body == "on") { relay = 1; digitalWrite(RELAY, HIGH); }
  if (body == "off") { relay = 0; digitalWrite(RELAY, LOW); }
  mqtt.publish("lab/esp/relay", relay ? "1" : "0", true);
}

void setup() {
  Serial.begin(115200);
  pinMode(RELAY, OUTPUT);
  digitalWrite(RELAY, LOW);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
  mqtt.setServer("broker.emqx.io", 1883);
  mqtt.setCallback(onMessage);
  mqtt.setKeepAlive(2);  // 让保活（PINGREQ/PINGRESP）在短时间的仿真里也出现
}

void reconnect() {
  Serial.print("mqtt=");
  if (mqtt.connect("esp-relay-01", "esp", "esp-pass", "lab/esp/status", 1, true, "offline")) {
    Serial.println("connected");
    mqtt.publish("lab/esp/status", "online", true);
    Serial.println(mqtt.subscribe("lab/esp/cmd", 1) ? "subscribed" : "subscribe-fail");
  } else {
    Serial.print("fail state="); Serial.println(mqtt.state());
    delay(500);
  }
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) { delay(20); return; }
  if (!mqtt.connected()) reconnect();
  mqtt.loop();
  if (mqtt.connected() && millis() - lastTelemetry >= 1000) {
    lastTelemetry = millis();
    char buf[48];
    snprintf(buf, sizeof buf, "{\"n\":%d,\"relay\":%d,\"ms\":%lu}", ++sent, relay, lastTelemetry);
    mqtt.publish("lab/esp/telemetry", buf);
    Serial.println(buf);
  }
  delay(10);
}
