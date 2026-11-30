/*
 * [INPUT]: AccelStepper 1.64 in DRIVER mode (STEP/DIR), an active-low A4988/DRV8825 ENABLE pin and the DRV8825 MODE2 pin.
 * [OUTPUT]: Moves to +200 and then -100 full steps, then disables the driver and keeps pulsing 50 steps.
 * [POS]: Real firmware fixture for stepper.firmware.test.mjs. All evidence comes from the driver model state.
 */
#include <AccelStepper.h>

#if defined(ARDUINO_ARCH_ESP32)
const uint8_t STEP_PIN = 4, DIR_PIN = 5, EN_PIN = 6, MODE2_PIN = 7;
#else
const uint8_t STEP_PIN = 3, DIR_PIN = 4, EN_PIN = 5, MODE2_PIN = 6;
#endif

AccelStepper stepper(AccelStepper::DRIVER, STEP_PIN, DIR_PIN);

void setup() {
  Serial.begin(115200);
  // Microstep selection: only the DRV8825 has its MODE2 wired; MODE2 high is 1/16 step (DRV8825 Table 1).
  pinMode(MODE2_PIN, OUTPUT);
  digitalWrite(MODE2_PIN, HIGH);
  stepper.setEnablePin(EN_PIN);
  // A4988/DRV8825 ENABLE is active low: invert AccelStepper's enable output.
  stepper.setPinsInverted(false, false, true);
  stepper.enableOutputs();
  stepper.setMaxSpeed(2000);
  stepper.setAcceleration(8000);
  stepper.runToNewPosition(200);
  Serial.print(F("at ")); Serial.println(stepper.currentPosition());
  stepper.runToNewPosition(-100);
  Serial.print(F("at ")); Serial.println(stepper.currentPosition());
  stepper.disableOutputs();
  stepper.runToNewPosition(-50);
  Serial.println(F("stepper done"));
}

void loop() {}
