// Mega：第二路硬件串口上的回环由外设配合；验证 USART 向量与寄存器档案，A0 ADC 与 Mega 引脚名
void setup() {
  Serial.begin(115200);
  Serial1.begin(38400);
  Serial1.write(0x56); Serial1.write((uint8_t)0x00); Serial1.write(0x11); Serial1.write((uint8_t)0x00);
  pinMode(13, OUTPUT);
  digitalWrite(13, HIGH);
}

void loop() {
  while (Serial1.available()) { Serial.write(Serial1.read()); }
}
