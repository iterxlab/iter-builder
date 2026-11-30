void setup() { Serial.begin(115200); }
void loop() {
  Serial.print("adc6="); Serial.print(analogRead(A6));
  Serial.print(" adc7="); Serial.println(analogRead(A7));
  delay(30);
}
