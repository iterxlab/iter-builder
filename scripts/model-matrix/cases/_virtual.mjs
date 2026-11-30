// 不进矩阵的模型：纯协议 / 虚拟设备，没有“该芯片的 Arduino 库”可言（照样各记一行 skipped，原因写清）。
export default [
  { model: 'i2c-regs', skip: '通用 I2C 寄存器表（虚拟器件，由电路数据定义寄存器），不对应任何芯片，没有对应的 Arduino 库' },
  { model: 'i2c-monitor', skip: 'I2C 总线监视器（level interface），只记录事务、不应答，不是器件；矩阵里作为 i2c 用例的旁路记录器使用' },
  { model: 'spi-monitor', skip: 'SPI 总线监视器（level interface），没有模型的 SPI 元件兜底用，不是器件' },
  { model: 'i2c-sensor', skip: '电路内联描述文件的通用 I2C 传感器，芯片由描述文件决定；各内置描述文件（sht3x、bh1750…）已各自单独成用例' },
  { model: 'uart-peer', skip: '虚拟串口对端（由刺激 send 字节），不对应任何芯片，没有对应的 Arduino 库' },
];
