/*
 * [INPUT]: PMS Library 1.1.0 on UNO SoftwareSerial (RX D7, TX D6) or ESP32-C3 Serial1 (RX GPIO7, TX GPIO6) at 9600 8N1.
 * [OUTPUT]: passive mode, one passive read (PM2.5 under atmospheric conditions), then sleep.
 * [POS]: Real firmware fixture for published.firmware.test.mjs; the test reads the pms5003 status events the firmware's commands cause.
 */
#include <PMS.h>
#ifdef ARDUINO_ARCH_ESP32
#define pmsPort Serial1
#else
#include <SoftwareSerial.h>
SoftwareSerial pmsPort(7, 6);
#endif

PMS pms(pmsPort);
PMS::DATA data;

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  pmsPort.begin(9600, SERIAL_8N1, 7, 6);
#else
  pmsPort.begin(9600);
#endif
  pms.passiveMode();
  delay(100);
  pms.requestRead();
  if (!pms.readUntil(data, 2000)) { Serial.println("no frame"); return; }
  Serial.print("pm25 "); Serial.println(data.PM_AE_UG_2_5);
  pms.sleep();
  delay(100);
  Serial.println("PMS done");
}

void loop() {}
