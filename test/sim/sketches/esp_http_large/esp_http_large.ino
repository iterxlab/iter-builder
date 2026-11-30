// 真实 HTTPClient 取一个比 lwIP 接收窗口（5760 字节）大得多的正文：慢慢读（每 512 字节停 5 ms），接收窗口会被填满再打开；
// 正文每行是 9 位序号 + 换行，固件逐行核对序号，丢段、错位、重复都会被数出来
#include <WiFi.h>
#include <HTTPClient.h>

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-net", "secret-pass");
}

void fetch() {
  HTTPClient http;
  http.begin("http://files.lan/big");
  int code = http.GET();
  Serial.print("code="); Serial.println(code);
  int size = http.getSize();
  Serial.print("size="); Serial.println(size);
  WiFiClient* stream = http.getStreamPtr();
  char line[16]; int at = 0; long total = 0; long lines = 0; long bad = 0;
  uint8_t buf[512];
  unsigned long start = millis();
  while (total < size && millis() - start < 20000) {
    int n = stream->available() ? stream->readBytes(buf, min((int)sizeof buf, stream->available())) : 0;
    for (int i = 0; i < n; i++) {
      if (buf[i] == '\n') {
        line[at] = 0;
        char want[16]; snprintf(want, sizeof want, "%09ld", lines);
        if (strcmp(line, want) != 0) bad++;
        lines++; at = 0;
      } else if (at < 15) line[at++] = buf[i];
    }
    total += n;
    delay(n ? 5 : 1);
  }
  http.end();
  Serial.print("read="); Serial.println(total);
  Serial.print("lines="); Serial.println(lines);
  Serial.print("bad="); Serial.println(bad);
}

void post() {
  HTTPClient http;
  http.begin("http://files.lan/report");
  http.addHeader("Content-Type", "text/plain");
  const char *headers[] = { "Content-Type" };
  http.collectHeaders(headers, 1);
  uint8_t payload[2500];
  for (unsigned i = 0; i < sizeof(payload); i++) payload[i] = 'a' + (i % 26);
  int code = http.POST(payload, sizeof(payload));
  Serial.print("post="); Serial.println(code);
  Serial.print("type="); Serial.println(http.header("Content-Type"));
  Serial.print("body="); Serial.println(http.getString());
  http.end();
  Serial.println("done");
}

void loop() {
  static bool ran = false;
  if (!ran && WiFi.status() == WL_CONNECTED) { ran = true; fetch(); post(); }
  delay(20);
}
