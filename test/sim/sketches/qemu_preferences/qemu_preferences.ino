// Print the completed Preferences commit; the host cuts power at this marker.
#include <Preferences.h>

void setup() {
  Serial.begin(115200);
  Preferences prefs;
  if (!prefs.begin("iterb-e4", false)) {
    Serial.println("PREFS_ERROR begin");
    return;
  }
  const uint32_t before = prefs.getUInt("boots", 0);
  const uint32_t after = before + 1;
  const size_t written = prefs.putUInt("boots", after);
  prefs.end();
  if (written != sizeof(after)) {
    Serial.println("PREFS_ERROR commit");
    return;
  }
  Serial.printf("PREFS %lu -> %lu\n", (unsigned long)before, (unsigned long)after);
}

void loop() { delay(10); }
