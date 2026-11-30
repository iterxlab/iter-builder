// 手机连小车自己开的热点遥控：GET /drive?dir=fwd&speed=60 → TB6612 两路同向、占空比 speed%；500 ms 没有命令自动停车
#include <WiFi.h>
#include <WebServer.h>

const int AIN1 = 6, AIN2 = 7, PWMA = 10, BIN1 = 3, BIN2 = 4, PWMB = 5;
WebServer server(80);
unsigned long lastCommand = 0;
bool moving = false;

void drive(int duty, bool forward) {
  digitalWrite(AIN1, forward); digitalWrite(AIN2, !forward);
  digitalWrite(BIN1, forward); digitalWrite(BIN2, !forward);
  analogWrite(PWMA, duty); analogWrite(PWMB, duty);
  moving = duty > 0;
}

void stopCar() {
  digitalWrite(AIN1, LOW); digitalWrite(AIN2, LOW); digitalWrite(BIN1, LOW); digitalWrite(BIN2, LOW);
  analogWrite(PWMA, 0); analogWrite(PWMB, 0);
  moving = false;
}

void handleDrive() {
  int speed = constrain(server.arg("speed").toInt(), 0, 100);
  String dir = server.arg("dir");
  lastCommand = millis();
  if (dir == "fwd" || dir == "back") drive(speed * 255 / 100, dir == "fwd"); else stopCar();
  server.send(200, "text/plain", moving ? "moving" : "stopped");
}

void setup() {
  Serial.begin(115200);
  for (int pin : {AIN1, AIN2, BIN1, BIN2}) pinMode(pin, OUTPUT);
  stopCar();
  WiFi.mode(WIFI_AP);
  WiFi.softAP("rc-car", "drive-pass");
  Serial.print("ap="); Serial.println(WiFi.softAPIP());
  server.on("/drive", handleDrive);
  server.begin();
}

void loop() {
  server.handleClient();
  if (moving && millis() - lastCommand > 500) stopCar();
}
