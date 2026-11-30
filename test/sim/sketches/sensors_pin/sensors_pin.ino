// 真实库：Adafruit DHT 单总线；HC-SR04 用 pulseIn 量回波
#include <DHT.h>

DHT dht(4, DHT22);

void setup() {
  Serial.begin(115200);
  dht.begin();
  pinMode(7, OUTPUT);
  pinMode(8, INPUT);
}

void loop() {
  static bool done = false;
  if (done || millis() < 2100) return;
  done = true;
  Serial.print("t=");
  Serial.print(dht.readTemperature(), 1);
  Serial.print(" h=");
  Serial.println(dht.readHumidity(), 1);
  digitalWrite(7, HIGH);
  delayMicroseconds(10);
  digitalWrite(7, LOW);
  Serial.print("us=");
  Serial.println(pulseIn(8, HIGH, 60000));
}
