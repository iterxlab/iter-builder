// 连上后每 10 ms 通知一次（值是 millis()），回归“同一固件两次运行手机侧的订阅时刻与通知数逐值相同”
#include <BLE2902.h>
#include <BLEDevice.h>
#include <BLEServer.h>
BLECharacteristic *ch;
volatile bool linked = false;
class Link : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { linked = true; Serial.printf("linked %lu\n", (unsigned long)micros()); }
  void onDisconnect(BLEServer *) override { linked = false; }
};
void setup() {
  Serial.begin(115200);
  BLEDevice::init("probe");
  BLEServer *s = BLEDevice::createServer();
  s->setCallbacks(new Link());
  BLEService *svc = s->createService("6f3a0001-9c2b-4d7e-8a11-5b7f2e6d9c01");
  ch = svc->createCharacteristic("6f3a0002-9c2b-4d7e-8a11-5b7f2e6d9c01", BLECharacteristic::PROPERTY_NOTIFY);
  ch->addDescriptor(new BLE2902());
  svc->start();
  BLEDevice::startAdvertising();
}
void loop() {
  if (linked) { uint32_t t = millis(); ch->setValue((uint8_t *)&t, 4); ch->notify(); }
  delay(10);
}
