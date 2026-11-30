// model-matrix: per-board logical pins. Mirrors scripts/model-matrix/boards.mjs (same names, same pins).
// The runner copies this header into every staged sketch; sketches include "mm_pins.h".
#pragma once
#include <Arduino.h>
#if defined(ARDUINO_ARCH_AVR)
#define MM_BOARD "uno"
#define MM_CS 10
#define MM_DC 9
#define MM_RST 8
#define MM_BUSY 7
#define MM_G0 2
#define MM_G1 3
#define MM_G2 4
#define MM_G3 5
#define MM_G4 6
#define MM_G5 7
#define MM_G6 8
#define MM_ADC0 A0
#define MM_ADC1 A1
#define MM_PWM0 9
#define MM_RX1 7
#define MM_TX1 6
#elif defined(CONFIG_IDF_TARGET_ESP32C3)
#define MM_BOARD "c3"
#define MM_CS 7
#define MM_DC 10
#define MM_RST 3
#define MM_BUSY 2
#define MM_G0 2
#define MM_G1 3
#define MM_G2 10
#define MM_G3 4
#define MM_G4 5
#define MM_G5 6
#define MM_G6 7
#define MM_ADC0 0
#define MM_ADC1 1
#define MM_PWM0 10
#define MM_RX1 7
#define MM_TX1 6
#elif defined(CONFIG_IDF_TARGET_ESP32S3)
#define MM_BOARD "s3"
#define MM_CS 10
#define MM_DC 14
#define MM_RST 21
#define MM_BUSY 38
#define MM_G0 4
#define MM_G1 5
#define MM_G2 6
#define MM_G3 7
#define MM_G4 15
#define MM_G5 16
#define MM_G6 17
#define MM_ADC0 1
#define MM_ADC1 2
#define MM_PWM0 14
#define MM_RX1 18
#define MM_TX1 17
#else
#error "model-matrix: unknown board (expected UNO, ESP32-C3 or ESP32-S3)"
#endif

// Second UART towards a UART peripheral: SoftwareSerial on UNO, Serial1 on explicit pins on ESP32.
// Use MM_UART_DECLARE once at file scope, then MM_UART_BEGIN(baud) in setup(); the port is mmPort.
#if defined(ARDUINO_ARCH_AVR)
#include <SoftwareSerial.h>
#define MM_UART_DECLARE() SoftwareSerial mmPort(MM_RX1, MM_TX1)
#define MM_UART_BEGIN(baud) mmPort.begin(baud)
#else
#define MM_UART_DECLARE() HardwareSerial &mmPort = Serial1
#define MM_UART_BEGIN(baud) Serial1.begin(baud, SERIAL_8N1, MM_RX1, MM_TX1)
#endif

// Result lines the runner parses: "MM <tag> <v1> <v2> ...", terminated by "MM done".
#define MM_BEGIN() do { Serial.begin(115200); delay(20); Serial.println("MM start " MM_BOARD); } while (0)
#define MM_FAIL(what) do { Serial.print("MM fail "); Serial.println(what); Serial.println("MM done"); } while (0)
#define MM_DONE() Serial.println("MM done")
