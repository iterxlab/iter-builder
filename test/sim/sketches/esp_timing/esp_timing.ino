// 验证 ESP32 族的逻辑层接管：Adafruit DHT 的读取入口（摄氏、华氏、热指数、强制读）与 HC-SR04 的 pulseIn / pulseInLong
#include <DHT.h>

const int TRIG = 5, ECHO_PIN = 7;

DHT air(4, DHT22);

unsigned long ping(bool longForm) {
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  return longForm ? pulseInLong(ECHO_PIN, HIGH, 60000) : pulseIn(ECHO_PIN, HIGH, 60000);
}

void setup() {
  Serial.begin(115200);
  air.begin();
  pinMode(TRIG, OUTPUT);
  digitalWrite(TRIG, LOW);
  pinMode(ECHO_PIN, INPUT);
  Serial.print("t="); Serial.print(air.readTemperature(), 1);
  Serial.print(" h="); Serial.print(air.readHumidity(), 1);
  Serial.print(" f="); Serial.print(air.readTemperature(true), 1);
  Serial.print(" hi="); Serial.println(air.computeHeatIndex(false), 1);
  Serial.print("us="); Serial.println(ping(false));
  Serial.print("long="); Serial.println(ping(true));
  Serial.print("short-timeout="); digitalWrite(TRIG, HIGH); delayMicroseconds(10); digitalWrite(TRIG, LOW); Serial.println(pulseIn(ECHO_PIN, HIGH, 100));
  Serial.print("no-trigger="); Serial.println(pulseIn(ECHO_PIN, HIGH, 2000));
  Serial.println("ready");
}

void loop() {
  static bool again = false;
  if (again || millis() < 4000) return;
  again = true;
  Serial.print("read="); Serial.print(air.read(true)); Serial.print(" t2="); Serial.println(air.readTemperature(), 1);
}
