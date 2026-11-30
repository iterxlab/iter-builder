// A global constructor that never returns: the firmware boots but never reaches setup().
// The result must say so (boot.setup false and a 'boot' warning) instead of looking like a blank screen.
struct Stuck {
  Stuck() {
    pinMode(4, INPUT_PULLUP);
    volatile bool forever = true;
    while (forever) {}
  }
};
Stuck stuck;

void setup() {
  Serial.begin(115200);
  Serial.println("SETUP");
}

void loop() { delay(100); }
