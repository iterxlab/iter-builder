// 真实 BLE 库：GATT 服务器，可读、可写（收到写入打到串口）、可通知（每 200ms 递增）
// Arduino-ESP32 4.x 的 BLE 库换成了新接口（<BLE.h>，值语义句柄，CCCD 随 Notify 属性自动建；3.x 的 BLEDevice.h / BLE2902.h 已删除），
// 3.x 仍用旧接口；两条分支建出同一个 GATT 数据库、同样的串口输出。
#include <Arduino.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>

static const BLEUUID SERVICE("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
BLECharacteristic counter;
volatile bool linked = false;

void setup() {
  Serial.begin(115200);
  BLE.begin("iterb-ble");
  BLEServer server = BLE.createServer();
  server.onConnect([](BLEServer &, const BLEConnInfo &) { linked = true; Serial.println("linked"); });
  server.onDisconnect([](BLEServer &, const BLEConnInfo &, uint8_t) { linked = false; Serial.println("unlinked"); });
  BLEService svc = server.createService(SERVICE);
  BLECharacteristic hello = svc.createCharacteristic(BLEUUID("beb5483e-36e1-4688-b7f5-ea07361b26a8"), BLEProperty::Read, BLEPermission::ReadOpen);
  hello.setValue(String("hello"));
  BLECharacteristic sink = svc.createCharacteristic(BLEUUID("beb5483e-36e1-4688-b7f5-ea07361b26a9"), BLEProperty::Write, BLEPermission::WriteOpen);
  sink.onWrite([](BLECharacteristic &c, const BLEConnInfo &) { Serial.print("wrote="); Serial.println(c.getStringValue()); });
  counter = svc.createCharacteristic(BLEUUID("beb5483e-36e1-4688-b7f5-ea07361b26aa"), BLEProperty::Notify, BLEPermission::ReadOpen);
  server.start();
  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(SERVICE);
  adv.start();
  Serial.println("adv-started");
}

void loop() {
  static uint8_t n = 0;
  if (linked) { counter.setValue(&n, 1); counter.notify(); n++; }
  delay(200);
}
#else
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
#endif
