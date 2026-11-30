/*
 * [INPUT]: MD_YX5300 1.3.1 (10-byte frames with checksum, feedback on) on UNO SoftwareSerial (RX D7, TX D6) at 9600 8N1.
 * [OUTPUT]: every status the library parses, as "sts <code hex> <data>", after begin(), a volume set and query, playing track 2 to its end,
 *           and a missing track; ends with "YX done".
 * [POS]: Real firmware fixture for dfplayer.firmware.test.mjs (yx5300 model).
 */
#include <MD_YX5300.h>
#include <SoftwareSerial.h>

SoftwareSerial mp3Port(7, 6);
MD_YX5300 mp3(mp3Port);

void show(const MD_YX5300::cbData *s) {
  Serial.print(F("sts ")); Serial.print(s->code, HEX); Serial.print(' '); Serial.println(s->data);
}

void drain(uint32_t ms) { uint32_t t = millis(); while (millis() - t < ms) mp3.check(); }

void setup() {
  Serial.begin(115200);
  mp3Port.begin(MD_YX5300::SERIAL_BPS);
  mp3.setCallback(show);
  mp3.begin();
  Serial.println(F("begun"));
  mp3.volume(15); drain(200);
  mp3.queryVolume(); drain(200);
  mp3.playTrack(2); drain(100);
  mp3.queryStatus(); drain(1200);
  mp3.playTrack(9); drain(200);
  Serial.println(F("YX done"));
}

void loop() {}
