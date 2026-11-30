// Real Arduino_GFX ILI9488 18-bit driver. C3 uses the public DataBus extension
// with Arduino HAL SPI/GPIO; the default HWSPI direct GPIO path bypasses the shim.
#include <Arduino_GFX_Library.h>
#ifdef ARDUINO_ARCH_ESP32
class HalSpiBus : public Arduino_DataBus {
 public:
  bool begin(int32_t speed=SPI_DEFAULT_FREQ,int8_t mode=GFX_NOT_DEFINED) override {
    _speed=speed>0?speed:8000000; _dataMode=mode<0?SPI_MODE0:mode;
    pinMode(7,OUTPUT); pinMode(10,OUTPUT);
    digitalWrite(7,HIGH); digitalWrite(10,HIGH);
    SPI.begin(4,-1,6,10); return true;
  }
  void beginWrite() override { SPI.beginTransaction(SPISettings(_speed,MSBFIRST,_dataMode)); digitalWrite(10,LOW); }
  void endWrite() override { digitalWrite(10,HIGH); SPI.endTransaction(); }
  void writeCommand(uint8_t c) override { digitalWrite(7,LOW); SPI.transfer(c); digitalWrite(7,HIGH); }
  void writeCommand16(uint16_t c) override { digitalWrite(7,LOW); write16(c); digitalWrite(7,HIGH); }
  void writeCommandBytes(uint8_t *p,uint32_t n) override { digitalWrite(7,LOW); writeBytes(p,n); digitalWrite(7,HIGH); }
  void write(uint8_t b) override { SPI.transfer(b); }
  void write16(uint16_t b) override { write(b>>8); write(b); }
  void writeRepeat(uint16_t b,uint32_t n) override { while(n--) write16(b); }
  void writeBytes(uint8_t *p,uint32_t n) override { while(n--) write(*p++); }
  void writePixels(uint16_t *p,uint32_t n) override { while(n--) write16(*p++); }
};
HalSpiBus bus;
#else
Arduino_HWSPI bus(7,10);
#endif
Arduino_ILI9488_18bit display(&bus,3,0,false);
void setup() {
 Serial.begin(115200);
 if(!display.begin()) return;
 display.drawPixel(0,0,0xf800); display.drawPixel(319,479,0x07e0);
 display.drawPixel(-1,0,0xffff); display.drawPixel(320,480,0xffff);
 delay(50); Serial.println("painted"); delay(100);
 display.drawPixel(10,10,0xf81f); Serial.println("off attempt"); delay(100);
 if(!display.begin()) return;
 display.drawPixel(1,1,0x001f); display.drawPixel(318,478,0xffff);
 delay(50); Serial.println("E3 done");
}
void loop() {}
