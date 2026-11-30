// model-matrix: AccelStepper 1.64.0 DRIVER mode (STEP=G0, DIR=G1) — examples/Bounce core calls.
#include "mm_pins.h"
#include <AccelStepper.h>
AccelStepper stepper(AccelStepper::DRIVER, MM_G0, MM_G1);
void setup() {
  MM_BEGIN();
  stepper.setMaxSpeed(2000);
  stepper.setAcceleration(8000);
  stepper.runToNewPosition(200);
  Serial.print("MM first "); Serial.println(stepper.currentPosition());
  stepper.runToNewPosition(-50);
  Serial.print("MM second "); Serial.println(stepper.currentPosition());
  MM_DONE();
}
void loop() {}
