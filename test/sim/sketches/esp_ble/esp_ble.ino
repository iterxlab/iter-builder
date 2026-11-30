// 真实 BLE 库：GATT 服务器，可读、可写（收到写入打到串口）、可通知（每 200ms 递增）
#include <BLE2902.h>
#include <BLEDevice.h>
#include <BLEServer.h>

BLECharacteristic *counter;
volatile bool linked = false;

class Link : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { linked = true; Serial.println("linked"); }
  void onDisconnect(BLEServer *) override { linked = false; Serial.println("unlinked"); }
};
class Sink : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override { Serial.print("wrote="); Serial.println(c->getValue().c_str()); }
};

void setup() {
  Serial.begin(115200);
  BLEDevice::init("iterb-ble");
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new Link());
  BLEService *svc = server->createService("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
  svc->createCharacteristic("beb5483e-36e1-4688-b7f5-ea07361b26a8", BLECharacteristic::PROPERTY_READ)->setValue("hello");
  svc->createCharacteristic("beb5483e-36e1-4688-b7f5-ea07361b26a9", BLECharacteristic::PROPERTY_WRITE)->setCallbacks(new Sink());
  counter = svc->createCharacteristic("beb5483e-36e1-4688-b7f5-ea07361b26aa", BLECharacteristic::PROPERTY_NOTIFY);
  counter->addDescriptor(new BLE2902());
  svc->start();
  BLEDevice::getAdvertising()->addServiceUUID("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
  BLEDevice::startAdvertising();
  Serial.println("adv-started");
}

void loop() {
  static uint8_t n = 0;
  if (linked) { counter->setValue(&n, 1); counter->notify(); n++; }
  delay(200);
}
