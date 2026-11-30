/*
 * [INPUT]: Arduino Stepper 1.1.3 and AccelStepper 1.64 (HALF4WIRE) on a ULN2003 board with a 28BYJ-48: IN1..IN4 on D8..D11.
 * [OUTPUT]: Stepper.h (pins IN1, IN3, IN2, IN4) takes 100 steps forward and 40 back; AccelStepper HALF4WIRE then moves to +300 half steps.
 *           Coils are released between the two libraries and at the end.
 * [POS]: Real firmware fixture for stepper.firmware.test.mjs. All evidence comes from the uln2003-stepper model state.
 */
#include <AccelStepper.h>
#include <Stepper.h>

const uint8_t IN1 = 8, IN2 = 9, IN3 = 10, IN4 = 11;

void release() { digitalWrite(IN1, LOW); digitalWrite(IN2, LOW); digitalWrite(IN3, LOW); digitalWrite(IN4, LOW); }

void setup() {
  Serial.begin(115200);
  Stepper stepper(2048, IN1, IN3, IN2, IN4);
  stepper.setSpeed(10);  // 10 rpm x 2048 steps = 341 steps/s
  stepper.step(100);
  stepper.step(-40);
  release();
  Serial.println(F("stepper.h done"));
  delay(50);
  AccelStepper accel(AccelStepper::HALF4WIRE, IN1, IN3, IN2, IN4);
  accel.setMaxSpeed(800);
  accel.setAcceleration(2000);
  accel.runToNewPosition(300);
  accel.disableOutputs();
  Serial.println(F("uln2003 done"));
}

void loop() {}
