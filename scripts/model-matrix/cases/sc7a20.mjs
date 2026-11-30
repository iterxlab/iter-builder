// SC7A20（士兰微，LIS3DH 寄存器兼容的国产加速度计）：Arduino 库管理器索引（$ITERB_HOME/indexes/libraries.json，2026-11-03 抓取）
// 里搜 "sc7a20" 没有任何库；兼容的 LIS3DH 库（Adafruit LIS3DH）begin() 校验 WHO_AM_I = 0x33，而 SC7A20 是 0x11，直接用会初始化失败。
// 常见做法是手写 Wire 寄存器读写，不属于“该芯片的常用 Arduino 库”，所以如实跳过。
export default { model: 'sc7a20', skip: 'Arduino 库管理器索引里没有 SC7A20 库（搜 sc7a20 无结果）；LIS3DH 兼容库校验 WHO_AM_I 0x33 而 SC7A20 为 0x11，没有可作基准的常用库' };
