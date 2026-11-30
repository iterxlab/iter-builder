// A global object that reads pins in its constructor, before the FreeRTOS scheduler runs
// (RotaryEncoder and many button libraries do this). Every read waits for the simulator host's reply;
// the shim must not block on a FreeRTOS queue then, or the firmware never reaches setup().
struct PinSampler {
  int high = 0;
  PinSampler() {
    pinMode(4, INPUT_PULLUP);
    for (int i = 0; i < 64; i++) high += digitalRead(4);
  }
};
PinSampler sampler;

void setup() {
  Serial.begin(115200);
  Serial.printf("CTOR READ %d\n", sampler.high);
}

void loop() { delay(100); }
