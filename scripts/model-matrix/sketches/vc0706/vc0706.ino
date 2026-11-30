// model-matrix: Adafruit VC0706 1.2.2 — examples/Snapshot core calls (begin, getVersion, setImageSize, takePicture, frameLength, readPicture).
#include "mm_pins.h"
#include <Adafruit_VC0706.h>
MM_UART_DECLARE();
Adafruit_VC0706 cam(&mmPort);
void snap(const char *tag) {
  if (!cam.takePicture()) { MM_FAIL("takePicture"); return; }
  uint32_t len = cam.frameLength();
  uint32_t left = len, sum = 0; uint8_t h0 = 0, h1 = 0; bool firstChunk = true;
  while (left > 0) {
    uint8_t n = left < 32 ? left : 32;
    uint8_t *buf = cam.readPicture(n);
    if (!buf) break;
    if (firstChunk) { h0 = buf[0]; h1 = buf[1]; firstChunk = false; }
    for (uint8_t i = 0; i < n; i++) sum += buf[i];
    left -= n;
  }
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(len); Serial.print(' ');
  Serial.print(h0); Serial.print(' '); Serial.print(h1); Serial.print(' '); Serial.println(sum);
  cam.resumeVideo();
}
void setup() {
  MM_BEGIN();
  MM_UART_BEGIN(38400);
  if (!cam.begin(38400)) { MM_FAIL("begin"); return; }
  if (!cam.getVersion()) { MM_FAIL("getVersion"); return; }
  cam.setImageSize(VC0706_160x120);
  Serial.print("MM size "); Serial.println(cam.getImageSize());
  delay(100);
  snap("first");
  delay(200);
  snap("second");
  MM_DONE();
}
void loop() {}
