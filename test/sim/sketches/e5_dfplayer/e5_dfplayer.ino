/*
 * [INPUT]: DFRobotDFPlayerMini 1.0.6: begin() with ACK on and its reset, then begin(port, false, false) for the queries; UNO SoftwareSerial (RX D7, TX D6) or ESP32-C3 Serial1
 *          (RX GPIO7, TX GPIO6) at 9600 8N1; BUSY on pin 5. The card holds 3 tracks of 1000 ms (circuit parameters).
 * [OUTPUT]: begin() result, volume and file-count queries, BUSY while playing, the track-finished report with its track number,
 *           the pointer after the track, and the FileIndexOut error for a missing track.
 * [POS]: Real firmware fixture for dfplayer.firmware.test.mjs; every value printed comes from the player over UART or from BUSY.
 *        Why the second begin(): in ACK mode the library's sendStack waits in while(_isSending) waitAvailable(), and waitAvailable only returns
 *        on a non-ACK message, so a command sent right after another always times out after 500 ms and leaves a TimeOut message that the next
 *        query reads as its answer (each result shifts by one). That is the library's own behaviour, so the sketch turns ACK off for the
 *        command/query phase, as a working firmware on the real module has to.
 */
#include <DFRobotDFPlayerMini.h>
#ifdef ARDUINO_ARCH_ESP32
#define playerPort Serial1
#else
#include <SoftwareSerial.h>
SoftwareSerial playerPort(7, 6);
#endif

const uint8_t BUSY_PIN = 5;
DFRobotDFPlayerMini player;

/* Waits for the next non-ACK message from the player. */
bool message(unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (player.available()) return true;
    delay(1);
  }
  return false;
}

void setup() {
  Serial.begin(115200);
  pinMode(BUSY_PIN, INPUT);
#ifdef ARDUINO_ARCH_ESP32
  playerPort.begin(9600, SERIAL_8N1, 7, 6);
#else
  playerPort.begin(9600);
#endif
  unsigned long start = millis();
  bool online = player.begin(playerPort);
  Serial.print("begin "); Serial.print(online); Serial.print(' '); Serial.println(millis() - start);
  player.begin(playerPort, false, false);
  player.volume(20);
  Serial.print("volume "); Serial.println(player.readVolume());
  Serial.print("files "); Serial.println(player.readFileCounts());
  Serial.print("idle busy "); Serial.println(digitalRead(BUSY_PIN));
  // Timed from before play(): the track starts when the module has the whole frame, and play() returns after the library's
  // 10 ms post-send delay, so the finished report comes at least trackMs after this stamp on any UART timing.
  unsigned long played = millis();
  player.play(2);
  delay(300);
  Serial.print("playing busy "); Serial.print(digitalRead(BUSY_PIN)); Serial.print(' '); Serial.println(player.readState());
  if (message(3000)) {
    Serial.print("finished "); Serial.print(player.readType()); Serial.print(' '); Serial.print(player.read());
    Serial.print(' '); Serial.println(millis() - played);
  }
  Serial.print("after busy "); Serial.print(digitalRead(BUSY_PIN)); Serial.print(' '); Serial.println(player.readCurrentFileNumber());
  player.play(9);
  if (message(1000)) { Serial.print("error "); Serial.print(player.readType()); Serial.print(' '); Serial.println(player.read()); }
  Serial.println("DF done");
}

void loop() {}
