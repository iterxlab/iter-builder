// E9 wm8960: SparkFun WM8960 Arduino Library 1.0.6 brings the codec up for DAC playback the way its Example_08 does
// (VREF/VMID, DAC -> output mixers -> headphones and speakers, PLL from a 24 MHz MCLK for 44.1 kHz, 16-bit I2S, slave),
// then sets volumes. On ESP32 the sketch also streams a stereo block to DACDAT through ESP_I2S (BCLK 4, LRCLK 5, DOUT 6).
#include <Wire.h>
#include <SparkFun_WM8960_Arduino_Library.h>
#if defined(ARDUINO_ARCH_ESP32)
#include <ESP_I2S.h>
I2SClass i2s;
#endif

WM8960 codec;

void setup() {
  Serial.begin(115200);
#if defined(ARDUINO_ARCH_ESP32)
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("begin=");
  Serial.println(codec.begin());

  codec.enableVREF();
  codec.enableVMID();
  codec.enableLD2LO();
  codec.enableRD2RO();
  codec.enableLOMIX();
  codec.enableROMIX();

  codec.enablePLL();
  codec.setPLLPRESCALE(WM8960_PLLPRESCALE_DIV_2);
  codec.setSMD(WM8960_PLL_MODE_FRACTIONAL);
  codec.setCLKSEL(WM8960_CLKSEL_PLL);
  codec.setSYSCLKDIV(WM8960_SYSCLK_DIV_BY_2);
  codec.setBCLKDIV(4);
  codec.setDCLKDIV(WM8960_DCLKDIV_16);
  codec.setPLLN(7);
  codec.setPLLK(0x86, 0xC2, 0x26);
  codec.setWL(WM8960_WL_16BIT);
  codec.enablePeripheralMode();

  codec.enableDacLeft();
  codec.enableDacRight();
  codec.disableDacMute();
  codec.enableHeadphones();
  codec.enableOUT3MIX();
  codec.setHeadphoneVolumeDB(-6.00);
  codec.enableSpeakers();
  codec.setSpeakerVolumeDB(0.00);
  codec.setDacLeftDigitalVolumeDB(0.00);
  codec.setDacRightDigitalVolumeDB(0.00);
  Serial.println("codec ready");

#if defined(ARDUINO_ARCH_ESP32)
  i2s.setPins(4, 5, 6);
  if (!i2s.begin(I2S_MODE_STD, 44100, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO)) { Serial.println("i2s-fail"); return; }
  int16_t block[128];
  for (int i = 0; i < 64; i++) {
    block[2 * i] = (i % 2) ? -8000 : 8000;
    block[2 * i + 1] = (i % 2) ? -1200 : 1200;
  }
  i2s.write(reinterpret_cast<uint8_t *>(block), sizeof(block));
  Serial.println("i2s sent");
#endif
  Serial.println("WM8960 done");
}

void loop() {}
