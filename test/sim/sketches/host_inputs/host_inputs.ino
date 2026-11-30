// 按键模块自带上拉（引脚用 INPUT，不开内部上拉）+ SoftwareSerial 外设：主控回显外设发来的每一行，并向外设发一句话
#include <SoftwareSerial.h>
SoftwareSerial peer(2, 3);  // RX = D2, TX = D3
int last = -1;
String line;

void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT);
  peer.begin(9600);
  peer.print("hello peer\n");
}

void loop() {
  int now = digitalRead(4);
  if (now != last) { last = now; Serial.print("key="); Serial.println(now); }
  while (peer.available()) {
    char c = peer.read();
    if (c == '\n') { Serial.print("got="); Serial.println(line); line = ""; } else if (c != '\r') line += c;
  }
}
