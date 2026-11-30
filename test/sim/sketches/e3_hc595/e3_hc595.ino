// Arduino shiftOut into a two-chip 74HC595 chain, observed at Q7S and the output latches.
const uint8_t ds = 2, shcp = 3, stcp = 4, oe = 5, mr = 6, q7s = 7;
void latch() { digitalWrite(stcp, HIGH); digitalWrite(stcp, LOW); }

void setup() {
  Serial.begin(115200);
  pinMode(ds, OUTPUT); pinMode(shcp, OUTPUT); pinMode(stcp, OUTPUT);
  pinMode(oe, OUTPUT); pinMode(mr, OUTPUT); pinMode(q7s, INPUT_PULLUP);
  digitalWrite(mr, HIGH); digitalWrite(oe, LOW);
  shiftOut(ds, shcp, MSBFIRST, 0x25);
  shiftOut(ds, shcp, MSBFIRST, 0x3C);
  latch();
  Serial.print("q7 "); Serial.println(digitalRead(q7s));
  delay(100);
  digitalWrite(oe, HIGH);
  delay(100);
  Serial.println("disabled");
  delay(100);
  Serial.print("off "); Serial.println(digitalRead(q7s));
  delay(100);
  digitalWrite(oe, LOW);
  shiftOut(ds, shcp, MSBFIRST, 0xFF);
  digitalWrite(mr, LOW); digitalWrite(mr, HIGH);
  latch();
  Serial.print("reset "); Serial.println(digitalRead(q7s));
  Serial.println("E3 done");
}

void loop() {}