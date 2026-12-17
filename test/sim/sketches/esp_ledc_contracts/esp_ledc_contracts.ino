/*
 * [INPUT]: Arduino-ESP32 核心 LEDC / analogWrite / GPIO API 与芯片 SOC_LEDC_* 宏。不依赖第三方库。
 * [OUTPUT]: 在真实 ESP32 / ESP32-S3 / ESP32-C3 固件中验证 LEDC 通道冲突、芯片通道/定时器/位宽上限、detach 释放、
 *           未绑定写拒绝、同定时器改频联动、按引脚独立的 analogWriteFrequency/Resolution、pinMode(INPUT) 停波，
 *           以及经典 ESP32 只读脚 GPIO34 的输出与内部上拉拒绝。
 * [POS]: test/sim/ledc-contracts.firmware.test.mjs 的固件夹具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#include <Arduino.h>
#include <soc/soc_caps.h>

#if CONFIG_IDF_TARGET_ESP32
static const uint8_t PIN_A = 16;
static const uint8_t PIN_B = 17;
static const uint8_t PIN_C = 18;
static const uint8_t PIN_D = 19;
static const uint8_t PIN_E = 21;
static const uint8_t PIN_PWM1 = 22;
static const uint8_t PIN_PWM2 = 23;
static const uint8_t INPUT_ONLY_PIN = 34;
static const uint8_t PULLUP_PIN = 25;
#elif CONFIG_IDF_TARGET_ESP32S3
static const uint8_t PIN_A = 4;
static const uint8_t PIN_B = 5;
static const uint8_t PIN_C = 6;
static const uint8_t PIN_D = 7;
static const uint8_t PIN_E = 15;
static const uint8_t PIN_PWM1 = 16;
static const uint8_t PIN_PWM2 = 17;
#else
static const uint8_t PIN_A = 4;
static const uint8_t PIN_B = 5;
static const uint8_t PIN_C = 6;
static const uint8_t PIN_D = 7;
static const uint8_t PIN_E = 10;
static const uint8_t PIN_PWM1 = 2;
static const uint8_t PIN_PWM2 = 3;
#endif

#ifdef SOC_LEDC_SUPPORT_HS_MODE
static const uint8_t LEDC_TOTAL_CH = SOC_LEDC_CHANNEL_NUM * 2;
#else
static const uint8_t LEDC_TOTAL_CH = SOC_LEDC_CHANNEL_NUM;
#endif

static const uint32_t SERVO_1500_US = 1229;  // 1500 / 20000 * 16384 -> 90 deg
static const uint32_t SERVO_1000_US = 819;   // 1000 / 20000 * 16384 -> 45 deg
static const uint32_t SERVO_2000_US = 1638;  // 2000 / 20000 * 16384 -> 135 deg

static void waitGo(char expected) {
  while (true) {
    while (Serial.available()) {
      if (Serial.read() == expected) return;
    }
    delay(5);
  }
}

void setup() {
  Serial.begin(115200);

  // 1. Unattached writes, detach, reads, and invalid parameter bounds.
  bool wUnattPin = ledcWrite(PIN_A, 100);
  bool wUnattCh = ledcWriteChannel(0, 100);
  bool detUnatt = ledcDetach(PIN_A);
  uint32_t rUnattDuty = ledcRead(PIN_A);
  uint32_t rUnattFreq = ledcReadFreq(PIN_A);
  bool badRes0 = ledcAttach(PIN_A, 50, 0);
  bool badFreq0 = ledcAttach(PIN_A, 0, 8);
  bool badResHigh = ledcAttach(PIN_A, 50, SOC_LEDC_TIMER_BIT_WIDTH + 1);
  bool badChHigh = ledcAttachChannel(PIN_A, 50, 8, LEDC_TOTAL_CH);
  Serial.printf("unattached=%d,%d,%d,%lu,%lu bounds=%d,%d,%d,%d\n",
                wUnattPin, wUnattCh, detUnatt,
                (unsigned long)rUnattDuty, (unsigned long)rUnattFreq,
                badRes0, badFreq0, badResHigh, badChHigh);

  // 2. Channel collision rejection + undisturbed live PWM on PIN_A.
  bool attA = ledcAttachChannel(PIN_A, 50, 14, 0);
  bool wrA = ledcWrite(PIN_A, SERVO_1500_US);
  bool collideB = ledcAttachChannel(PIN_B, 50, 14, 0);
  bool wrBRejected = ledcWrite(PIN_B, SERVO_1000_US);
  Serial.printf("collision=%d,%d,%d,%d readA=%lu,%lu\n",
                attA, wrA, collideB, wrBRejected,
                (unsigned long)ledcRead(PIN_A), (unsigned long)ledcReadFreq(PIN_A));
  waitGo('1');

  // 3. Detach frees channel & timer, rejects post-detach writes, and allows PIN_B to acquire ch 0.
  bool detA = ledcDetach(PIN_A);
  bool wrAAfter = ledcWrite(PIN_A, SERVO_1500_US);
  bool wrChAfter = ledcWriteChannel(0, SERVO_1500_US);
  bool detA2 = ledcDetach(PIN_A);
  bool attB = ledcAttachChannel(PIN_B, 50, 14, 0);
  bool wrChB = ledcWriteChannel(0, SERVO_1000_US);
  waitGo('2');
  bool detB = ledcDetach(PIN_B);
  Serial.printf("reacquire=%d,%d,%d,%d,%d,%d,%d\n",
                detA, wrAAfter, wrChAfter, detA2, attB, wrChB, detB);

  // 4. Timer pool exhaustion, sharing, shared-timer frequency propagation, and freeing.
  bool t1 = ledcAttach(PIN_A, 500, 8);
  bool t2 = ledcAttach(PIN_B, 600, 8);
  bool t3 = ledcAttach(PIN_C, 700, 8);
  bool t4 = ledcAttach(PIN_D, 800, 8);
#ifndef SOC_LEDC_SUPPORT_HS_MODE
  bool t5Distinct = ledcAttach(PIN_E, 900, 8);
  bool t5Shared = ledcAttach(PIN_E, 500, 8);
  // All 4 timers are full and timer 0 is shared with PIN_A: analogWriteFrequency must roll back cleanly without dirtying analogPinFreq[PIN_E].
  analogWriteFrequency(PIN_E, 950);
  uint32_t freqAfterRejected = ledcReadFreq(PIN_E);
  uint32_t chgFreq = ledcChangeFrequency(PIN_A, 550, 8);
  uint32_t peerFreq = ledcReadFreq(PIN_E);
  bool freeT4 = ledcDetach(PIN_D);
  bool freeE = ledcDetach(PIN_E);
  analogWrite(PIN_E, 64);
  uint32_t freqAfterDefaultAw = ledcReadFreq(PIN_E);
  ledcDetach(PIN_E);
  bool t5AfterFree = ledcAttach(PIN_E, 900, 8);
  Serial.printf("timers1g=%d,%d,%d,%d,%d,%d,%lu,%lu,%lu,%d,%d,%lu,%d\n",
                t1, t2, t3, t4, t5Distinct, t5Shared,
                (unsigned long)freqAfterRejected,
                (unsigned long)chgFreq, (unsigned long)peerFreq,
                freeT4, freeE, (unsigned long)freqAfterDefaultAw, t5AfterFree);
  ledcDetach(PIN_A); ledcDetach(PIN_B); ledcDetach(PIN_C); ledcDetach(PIN_E);
#else
  bool t5SecondGroup = ledcAttach(PIN_E, 900, 8);
  bool peerAttach = ledcAttach(PIN_PWM1, 500, 8);
  uint32_t chgFreq = ledcChangeFrequency(PIN_A, 550, 8);
  uint32_t peerFreq = ledcReadFreq(PIN_PWM1);
  bool res20 = ledcAttach(PIN_PWM2, 50, 20);
  Serial.printf("timers2g=%d,%d,%d,%d,%d,%d,%lu,%lu,%d\n",
                t1, t2, t3, t4, t5SecondGroup, peerAttach,
                (unsigned long)chgFreq, (unsigned long)peerFreq, res20);
  ledcDetach(PIN_A); ledcDetach(PIN_B); ledcDetach(PIN_C); ledcDetach(PIN_D);
  ledcDetach(PIN_E); ledcDetach(PIN_PWM1); ledcDetach(PIN_PWM2);
#endif

  // 5. Per-pin analogWriteFrequency & analogWriteResolution do not clobber each other.
  analogWriteFrequency(PIN_PWM1, 50);
  analogWriteResolution(PIN_PWM1, 14);
  analogWriteFrequency(PIN_PWM2, 1000);
  analogWriteResolution(PIN_PWM2, 8);
  analogWrite(PIN_PWM1, SERVO_2000_US);
  analogWrite(PIN_PWM2, 64);
  Serial.printf("perpin=%lu,%lu\n",
                (unsigned long)ledcReadFreq(PIN_PWM1),
                (unsigned long)ledcReadFreq(PIN_PWM2));
  waitGo('3');

  // 6. Switching an active PWM pin to INPUT stops PWM and releases its LEDC channel.
  pinMode(PIN_PWM2, INPUT);
  bool wrAfterInput = ledcWrite(PIN_PWM2, 128);
  Serial.printf("inputstop=%d\n", wrAfterInput);
  waitGo('4');

#if CONFIG_IDF_TARGET_ESP32
  // 7. Classic ESP32 input-only GPIO34 rejects output drive, LEDC, analogWrite, and internal pull-up.
  pinMode(INPUT_ONLY_PIN, OUTPUT);
  digitalWrite(INPUT_ONLY_PIN, HIGH);
  bool ledc34 = ledcAttach(INPUT_ONLY_PIN, 50, 12);
  analogWrite(INPUT_ONLY_PIN, 128);
  pinMode(INPUT_ONLY_PIN, INPUT_PULLUP);
  pinMode(PULLUP_PIN, INPUT_PULLUP);
  int read34 = digitalRead(INPUT_ONLY_PIN);
  int readNormal = digitalRead(PULLUP_PIN);
  Serial.printf("inputonly=%d,%d,%d\n", ledc34, read34, readNormal);
#endif

  Serial.println("contracts-done");
}

void loop() {
  delay(50);
}
