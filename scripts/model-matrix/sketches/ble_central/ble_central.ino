// model-matrix: arduino-esp32 BLE — examples/Server core calls (one read/write characteristic, advertising, write callback).
#include "mm_pins.h"
#include <BLEDevice.h>
#include <BLEServer.h>
#define SERVICE_UUID "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHAR_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
volatile bool linked = false;
volatile bool written = false;
String value;
class Link : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { linked = true; }
  void onDisconnect(BLEServer *) override { linked = false; }
};
class Sink : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override { value = c->getValue().c_str(); written = true; }
};
void setup() {
  MM_BEGIN();
  BLEDevice::init("mm-ble");
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new Link());
  BLEService *svc = server->createService(SERVICE_UUID);
  BLECharacteristic *c = svc->createCharacteristic(CHAR_UUID, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  c->setCallbacks(new Sink());
  c->setValue("hello-mm");
  svc->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE_UUID);
  BLEDevice::startAdvertising();
  Serial.println("MM ready");
  unsigned long start = millis();
  while (!linked && millis() - start < 8000) delay(20);
  if (!linked) { MM_FAIL("no central"); return; }
  delay(1500);  // let the phone finish service discovery before it reads and writes
  Serial.println("MM first 1");
  start = millis();
  while (!written && millis() - start < 5000) delay(20);
  if (!written) { MM_FAIL("no write"); return; }
  Serial.print("MM second "); Serial.println(value);
  delay(200);
  MM_DONE();
}
void loop() {}
