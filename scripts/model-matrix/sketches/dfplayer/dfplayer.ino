// model-matrix: DFRobotDFPlayerMini 1.0.6 — examples/GetStarted + FullFunction queries (9600 on RX1/TX1, BUSY on G0).
// After begin() with ACK the sketch re-begins without ACK/reset: in ACK mode the library reads the previous command's
// timeout as the next query's answer (library behaviour on the real module too; see test/sim/sketches/e5_dfplayer).
#include "mm_pins.h"
#include <DFRobotDFPlayerMini.h>
MM_UART_DECLARE();
DFRobotDFPlayerMini player;
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, INPUT);
  MM_UART_BEGIN(9600);
  bool online = player.begin(mmPort);
  player.begin(mmPort, false, false);
  player.volume(20);
  int vol = player.readVolume();
  int files = player.readFileCounts();
  player.play(2);
  delay(300);
  int busy = digitalRead(MM_G0);
  int current = player.readCurrentFileNumber();
  Serial.print("MM first "); Serial.print(online); Serial.print(' '); Serial.print(vol); Serial.print(' ');
  Serial.print(files); Serial.print(' '); Serial.print(busy); Serial.print(' '); Serial.println(current);
  delay(200);
  int files2 = player.readFileCounts();
  Serial.print("MM second "); Serial.println(files2);
  MM_DONE();
}
void loop() {}
