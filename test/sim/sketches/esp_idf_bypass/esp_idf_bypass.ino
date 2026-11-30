// 验证链接审计：固件引用绕开替身的 IDF 驱动（新旧 I2C、spi_device、旧版 I2S、旧版 RMT）。入口只声明不带头文件（新旧头文件互相冲突），永远不执行，只为让符号真实链接进 ELF；没用新版 I2S 驱动，旧版驱动的冲突检查放行，设备构建与仿真构建都照常进 setup() 打印 linked
extern "C" {
int spi_device_transmit(void *, void *);
int i2c_new_master_bus(const void *, void **);
int i2s_driver_install(int, const void *, int, void *);
int rmt_driver_install(int, size_t, int);
}

void setup() {
  Serial.begin(115200);
  if (millis() == 0xfffffff0) {
    spi_device_transmit(nullptr, nullptr);
    i2c_new_master_bus(nullptr, nullptr);
    i2s_driver_install(0, nullptr, 0, nullptr);
    rmt_driver_install(0, 0, 0);
  }
  Serial.println("linked");
}

void loop() { delay(100); }
