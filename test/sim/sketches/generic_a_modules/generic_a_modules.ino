/*
 * [INPUT]: Arduino core GPIO/PWM/interrupt APIs only (digitalRead, attachInterrupt, digitalWrite, analogWrite, millis).
 * [OUTPUT]: Serial lines for what the firmware saw: "O<n>" obstacle count (INT0 falling edges on D2),
 *           "T<0|1>@<ms>" touch output changes on D3, "P<0|1>@<ms>" PIR output changes on D4.
 *           Drives a low trigger pulse on D7 (NE555 relay board), an L298P DIR/PWM shield (DIR D12, PWM D10) and a DRV8837 (IN1 D5, IN2 D6).
 * [POS]: Real UNO firmware fixture for generic-a.firmware.test.mjs. All evidence comes from the circuit.
 * [PROTOCOL]: Update this header when changing the fixture.
 */
const uint8_t OBSTACLE = 2, TOUCH = 3, PIR = 4, TRIGGER = 7, DRV_IN1 = 5, DRV_IN2 = 6, SHIELD_PWM = 10, SHIELD_DIR = 12;

volatile uint16_t obstacles = 0;
void onObstacle() { obstacles++; }

uint16_t reported = 0;
int touchLevel = LOW, pirLevel = LOW;
uint8_t step = 0;

void report(char tag, int level) {
  Serial.print(tag);
  Serial.print(level);
  Serial.print('@');
  Serial.println(millis());
}

void setup() {
  Serial.begin(115200);
  pinMode(OBSTACLE, INPUT);
  pinMode(TOUCH, INPUT);
  pinMode(PIR, INPUT);
  // Latch HIGH before switching to output: pinMode first would drive the low-active NE555 trigger low for a moment and fire the relay.
  digitalWrite(TRIGGER, HIGH);
  pinMode(TRIGGER, OUTPUT);
  pinMode(DRV_IN1, OUTPUT);
  pinMode(DRV_IN2, OUTPUT);
  pinMode(SHIELD_PWM, OUTPUT);
  pinMode(SHIELD_DIR, OUTPUT);
  attachInterrupt(digitalPinToInterrupt(OBSTACLE), onObstacle, FALLING);
}

void loop() {
  noInterrupts();
  uint16_t count = obstacles;
  interrupts();
  if (count != reported) {
    reported = count;
    Serial.print('O');
    Serial.println(count);
  }
  int t = digitalRead(TOUCH);
  if (t != touchLevel) { touchLevel = t; report('T', t); }
  int p = digitalRead(PIR);
  if (p != pirLevel) { pirLevel = p; report('P', p); }

  unsigned long now = millis();
  if (step == 0 && now >= 300) { digitalWrite(TRIGGER, LOW); step++; }
  if (step == 1 && now >= 310) { digitalWrite(TRIGGER, HIGH); step++; }
  if (step == 2 && now >= 400) {
    digitalWrite(SHIELD_DIR, HIGH);
    analogWrite(SHIELD_PWM, 255);
    analogWrite(DRV_IN1, 128);
    digitalWrite(DRV_IN2, LOW);
    step++;
  }
  if (step == 3 && now >= 800) { digitalWrite(SHIELD_DIR, LOW); step++; }
  if (step == 4 && now >= 1200) {
    analogWrite(SHIELD_PWM, 0);
    digitalWrite(DRV_IN1, HIGH);
    digitalWrite(DRV_IN2, HIGH);
    step++;
  }
}
