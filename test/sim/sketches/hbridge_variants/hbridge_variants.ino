/*
 * [INPUT]: Arduino GPIO/PWM core APIs, shared between UNO and ESP32-C3.
 * [OUTPUT]: Both directions, both equal input rows, input/enable PWM and disabled L293D.
 * [POS]: Real firmware fixture for hbridge-variants.firmware.test.mjs. All evidence comes from the circuit.
 * [PROTOCOL]: Update this header when changing the fixture.
 */
#if defined(ARDUINO_ARCH_ESP32)
const uint8_t INPUT_A = 4, INPUT_B = 5, TI_INPUT_A = 6, TI_ENABLE = 7;
#else
// D5/D6 both use the 8-bit Timer0 fast-PWM mode on UNO.
const uint8_t INPUT_A = 5, INPUT_B = 7, TI_INPUT_A = 8, TI_ENABLE = 6;
#endif

const uint16_t PHASE_MS = 400;

void setInputs(uint8_t a, uint8_t b, uint8_t enable) {
  digitalWrite(INPUT_A, a);
  digitalWrite(INPUT_B, b);
  digitalWrite(TI_INPUT_A, a);
  digitalWrite(TI_ENABLE, enable);
}

void setup() {
  pinMode(INPUT_A, OUTPUT);
  pinMode(INPUT_B, OUTPUT);
  pinMode(TI_INPUT_A, OUTPUT);
  pinMode(TI_ENABLE, OUTPUT);
  setInputs(LOW, LOW, LOW);
  delay(PHASE_MS);
  setInputs(HIGH, LOW, HIGH);
  delay(PHASE_MS);
  setInputs(LOW, HIGH, HIGH);
  delay(PHASE_MS);
  setInputs(HIGH, HIGH, HIGH);
  delay(PHASE_MS);
  setInputs(LOW, LOW, HIGH);
  delay(PHASE_MS);
  digitalWrite(TI_INPUT_A, HIGH);
  analogWrite(INPUT_A, 128);
  analogWrite(TI_ENABLE, 128);
  delay(PHASE_MS);
#if defined(ARDUINO_ARCH_ESP32)
  ledcDetach(INPUT_A);
  ledcDetach(TI_ENABLE);
#endif
  setInputs(HIGH, LOW, LOW);
  delay(PHASE_MS);
  digitalWrite(TI_ENABLE, HIGH);
}

void loop() { delay(10); }
