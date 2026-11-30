// 配网类固件：WiFiManager.autoConnect 先用 Wi-Fi 驱动存下的凭据连网，没有凭据就开配网热点；固件里没有任何 SSID 字面量
#include <WiFiManager.h>

void setup() {
  Serial.begin(115200);
  WiFiManager wm;
  wm.setConfigPortalTimeout(3);
  bool ok = wm.autoConnect("iterb-setup");
  Serial.println(ok ? "wm=connected" : "wm=portal-timeout");
  if (ok) { Serial.print("ip="); Serial.println(WiFi.localIP()); }
}

void loop() { delay(20); }
