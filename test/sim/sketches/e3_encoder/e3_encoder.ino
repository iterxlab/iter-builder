// Paul Stoffregen Encoder: complete quadrature cycles and the mechanical switch.
#include <Encoder.h>
Encoder shaft(2, 3);

void sample(const char *tag) {
  Serial.print(tag); Serial.print(' ');
  Serial.print(shaft.read()); Serial.print(' ');
  Serial.println(digitalRead(4));
}

void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT_PULLUP);
  shaft.write(0);
  Serial.println("ready");
  delay(160); sample("cw");
  delay(160); sample("ccw");
  delay(160); sample("off");
  delay(160); sample("restored");
  Serial.println("E3 done");
}

void loop() {}