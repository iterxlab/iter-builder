// B2 ad9833: two AD9833 on the UNO hardware SPI bus (SPI_MODE2 in both libraries), one per library.
// FSYNC D10: Rob Tillaart AD9833 0.4.5 - square wave (DAC MSB) at 1 kHz on FREQ0, PHASE0 45 degrees.
// FSYNC D9: MajicDesigns MD_AD9833 1.3.0 - triangle at 440 Hz on FREQ1 / PHASE1 (90 degrees), selected with FSELECT/PSELECT.
#include <SPI.h>
#include <AD9833.h>
#include <MD_AD9833.h>

AD9833 rob(10);
MD_AD9833 md(9);

void setup() {
  Serial.begin(115200);
  SPI.begin();
  rob.begin();
  rob.setFrequency(1000.0, 0);
  rob.setPhase(45.0, 0);
  rob.setWave(AD9833_SQUARE1);
  md.begin();
  md.setFrequency(MD_AD9833::CHAN_1, 440.0);
  md.setPhase(MD_AD9833::CHAN_1, 900);
  md.setActiveFrequency(MD_AD9833::CHAN_1);
  md.setActivePhase(MD_AD9833::CHAN_1);
  md.setMode(MD_AD9833::MODE_TRIANGLE);
  Serial.println("ad9833 done");
}

void loop() {}
