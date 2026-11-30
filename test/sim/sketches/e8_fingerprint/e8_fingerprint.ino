/*
 * [INPUT]: Adafruit Fingerprint Sensor Library 2.1.4 on UNO SoftwareSerial (RX D2, TX D3) at the AS608 factory 57600 baud.
 * [OUTPUT]: verifyPassword(), getParameters() (capacity, baud), getTemplateCount(), then for each finger placed: getImage / image2Tz / fingerFastSearch
 *           with the matched id and confidence, or the search code; then an enrollment of a new finger at id 9 and a search that finds it.
 * [POS]: Real firmware fixture for fingerprint.firmware.test.mjs; every value printed comes from the module over UART.
 */
#include <Adafruit_Fingerprint.h>
#include <SoftwareSerial.h>

SoftwareSerial fpSerial(2, 3);
Adafruit_Fingerprint finger(&fpSerial);

/* Waits until getImage() returns OK (finger on the window), up to ms. */
uint8_t waitImage(unsigned long ms) {
  unsigned long start = millis();
  uint8_t p;
  do { p = finger.getImage(); } while (p == FINGERPRINT_NOFINGER && millis() - start < ms);
  return p;
}

void search(const char *label) {
  uint8_t p = waitImage(5000);
  Serial.print(label); Serial.print(" image "); Serial.println(p);
  p = finger.image2Tz();
  Serial.print(label); Serial.print(" tz "); Serial.println(p);
  p = finger.fingerFastSearch();
  Serial.print(label); Serial.print(" search "); Serial.print(p);
  if (p == FINGERPRINT_OK) { Serial.print(' '); Serial.print(finger.fingerID); Serial.print(' '); Serial.print(finger.confidence); }
  Serial.println();
}

void setup() {
  Serial.begin(115200);
  finger.begin(57600);
  Serial.print("password "); Serial.println(finger.verifyPassword());
  Serial.print("params "); Serial.print(finger.getParameters()); Serial.print(' ');
  Serial.print(finger.capacity); Serial.print(' '); Serial.println(finger.baud_rate);
  finger.getTemplateCount();
  Serial.print("templates "); Serial.println(finger.templateCount);
  Serial.print("empty window "); Serial.println(finger.getImage());
  Serial.println("place");
  search("known");
  Serial.println("swap");
  delay(200);
  search("stranger");
  // Enroll the stranger at id 9: two images, model, store.
  Serial.print("enroll "); Serial.print(finger.getImage()); Serial.print(finger.image2Tz(1));
  Serial.print(finger.getImage()); Serial.print(finger.image2Tz(2));
  Serial.print(finger.createModel()); Serial.println(finger.storeModel(9));
  search("enrolled");
  finger.getTemplateCount();
  Serial.print("templates "); Serial.println(finger.templateCount);
  Serial.println("FP done");
}

void loop() {}
