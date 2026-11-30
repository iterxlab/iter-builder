// 冷启动计数靠串口：每次上电都从头跑 setup，RAM 不跨掉电保留
int boots = 0;

void setup() {
  boots++;
  Serial.begin(115200);
  Serial.print("boot=");
  Serial.println(boots);
  pinMode(13, OUTPUT);
  digitalWrite(13, HIGH);
}

void loop() {}
