// A real 4×3 keypad matrix, not five independent buttons.
#include <Keypad.h>
char labels[4][3] = {{'1','2','3'}, {'4','5','6'}, {'7','8','9'}, {'*','0','#'}};
byte rows[4] = {2, 3, 4, 5};
byte cols[3] = {6, 7, 10};
Keypad pad(makeKeymap(labels), rows, cols, 4, 3);

void sample(const char *tag) {
  unsigned long start = millis();
  char found = NO_KEY;
  while (millis() - start < 120) {
    const char key = pad.getKey();
    if (key != NO_KEY) found = key;
    delay(1);
  }
  Serial.print(tag); Serial.print(' ');
  Serial.println(found == NO_KEY ? '-' : found);
}

void setup() {
  Serial.begin(115200);
  pad.setDebounceTime(5);
  Serial.println("ready");
  sample("first");
  sample("off");
  sample("restored");
  Serial.println("E3 done");
}

void loop() {}