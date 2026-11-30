// 真实库：Adafruit DHT 单总线；HC-SR04 用 pulseIn 量回波；Serial2 和外接串口设备来回
#include <DHT.h>

DHT dht(PB3, DHT22);

void setup() {
  Serial.begin(115200);
  dht.begin();
  pinMode(PB4, OUTPUT);
  pinMode(PB5, INPUT);
}

void loop() {
  static bool done = false;
  if (done || millis() < 2100) return;
  done = true;
  Serial.print("t=");
  Serial.print(dht.readTemperature(), 1);
  Serial.print(" h=");
  Serial.println(dht.readHumidity(), 1);
  digitalWrite(PB4, HIGH);
  delayMicroseconds(10);
  digitalWrite(PB4, LOW);
  Serial.print("us=");
  Serial.println(pulseIn(PB5, HIGH, 60000));
}
