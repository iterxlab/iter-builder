/**
 * [INPUT]: 依赖 McuPort 的引脚电平监听（onPin）与设备侧强驱动（drive），./bus 的 I2cBus。
 * [OUTPUT]: 对外提供 watchI2cPins(port, sda, scl, bus, {decodes})：decodes() 为假时（引脚此刻属于 I2C 外设，事务已经由外设交给同一条总线）不解码，不会重复投递；在同一对 SDA/SCL 上按电平解码固件“直接翻引脚”的 I2C（起始、地址、写字节、应答、停止），
 *           事务交给与硬件 I2C 同一条 I2cBus，应答位由被寻址的设备拉低 SDA。
 * [POS]: sim/world 的引脚级 I2C；用于引擎的 I2C 外设模型只承载外设寄存器事务、而固件绕开外设直接翻引脚的场合。
 *        根因：arduino-pico 的 Wire.endTransmission() 在没有写字节时（I2C 扫描的标准写法）不走 I2C 外设——RP2040 的 I2C 硬件做不了零长度写——
 *        而是把 SDA/SCL 切成 SIO、用 INPUT_PULLUP + 方向切换模拟开漏，逐位发地址并读应答位（libraries/Wire/src/Wire.cpp _probe）。
 *        rp2040js 只把 I2C 外设的事务交给主机，引脚翻转没有设备在听，所以扫描在仿真里一个设备都扫不到（实物上设备会应答）。
 *        读方向（设备驱动数据位）不在这里：MCU 直接翻引脚读数据的固件只做零长度探测时用不到它。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/**
 * 解码一对引脚上的 I2C。电平变化来自端口（MCU 驱动、上拉、设备驱动合成后的线电平）：
 * SCL 高时 SDA 下降 = 起始/重复起始，SDA 上升 = 停止；SCL 上升沿采样数据位；第 8 位后的 SCL 下降沿由被寻址设备拉低 SDA 应答，第 9 个时钟后放开。
 */
export function watchI2cPins(port, sda, scl, bus, { decodes = () => true } = {}) {
  let sclLevel = port.level(scl); let sdaLevel = port.level(sda);
  let active = false; let bits = 0; let byte = 0; let addressed = false; let write = false; let acking = false;
  const release = () => { if (acking) { acking = false; port.drive(sda, null); } };
  const reset = () => { bits = 0; byte = 0; };
  /* 引脚交回外设时丢掉半截事务（放开应答、复位位计数），之后的电平变化不解码 */
  const off = () => {
    if (!decodes()) { release(); if (active) bus.stop(); active = false; addressed = false; reset(); return true; }
    return false;
  };
  port.onPin(sda, (level) => {
    const was = sdaLevel; sdaLevel = level;
    if (off()) return;
    if (acking || sclLevel !== 1 || was === level) return;
    if (level === 0) { bus.start(); active = true; addressed = false; reset(); return; }
    if (level === 1 && active) { bus.stop(); active = false; addressed = false; reset(); }
  });
  port.onPin(scl, (level) => {
    const was = sclLevel; sclLevel = level;
    if (off()) return;
    if (!active || was === level) return;
    if (level === 1) {
      if (bits < 8) { byte = (byte << 1) | (sdaLevel === 1 ? 1 : 0); bits++; }
      return;
    }
    /* SCL 下降：第 8 位刚结束 → 应答位开始；第 9 个时钟结束 → 放开 SDA，下一字节 */
    if (bits === 8 && !acking) {
      let ack;
      if (!addressed) {
        write = (byte & 1) === 0;
        ack = bus.connect(byte >> 1, write);
        addressed = true;
      } else {
        ack = write ? bus.write(byte) : false;
      }
      if (ack) { acking = true; port.drive(sda, 0); }
      bits = 9;
      return;
    }
    if (bits === 9) { release(); reset(); }
  });
}
