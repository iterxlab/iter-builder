# uart/described/

2026-12-05（Phase 3C）：新增上海贝岭 BL0942 免校准电能计量纯 JSON 描述符 bl0942.mjs（由 devices/phase3-ic-pack.mjs 经 describedUartDevice 编译导出，暂不改动本目录 index.mjs）。
2026-12-04（Phase 2A）：新建声明式 UART 描述文件子模块，首批落地 modbus-meter、ndir-gas、mmwave-radar、dy-player 4 款高频串口外设模型并统一导出 PHASE2_UART_DEVICES。

> L2 | 父级: ../AGENTS.md

成员清单
index.mjs: 出口；导出 UART_DESCRIPTORS、modbusMeter、ndirGas、mmwaveRadar、dyPlayer、uartSensor 以及汇总数组 PHASE2_UART_DEVICES（供 devices/index.mjs 统一注册）。
modbus-meter.mjs: Modbus-RTU 电能/电压/电流表（PZEM004T、AC301、SUI-101A）；支持 0x03 读保持寄存器与 0x04 读输入寄存器返回编码后的电压/电流/有功功率（activePower，避开 SET_ENVELOPE 的 power）/电能/频率/功率因数 + Modbus CRC-16 + set 注入，PZEM004T 另支持 0x42 清零电能。
ndir-gas.mjs: UART 气体传感器（MHZ14A、ACD1200、ZE08、S8）；覆盖 MH-Z14A 9 字节补码帧问答与 0x78 主动切换、ACD1200 变长 0x10/0x20 帧、ZE08 主动上报与 0x86 问答、Senseair S8 Modbus-RTU（含 0xFE 任意地址）0x04 读浓度。
mmwave-radar.mjs: 24G/60G 毫米波雷达（LD2411S、LD6003、R60A、S3KM111L）；按 intervalMs 周期汇报目标存在/运动/静止状态（targetState: 0/1/2）、距离 cm 与能量，LD2411S 另支持 FD FC FB FA 固件查询。
dy-player.mjs: DY 系列 0xAA 串口语音模块（DY-SV17F、DY-HV20T、DY-HV8F、DY-HL50F、DY1900A）；解析播放/暂停/停止/上下曲/指定曲目/选曲/音量与查询帧，维护 track/volume/playing/status 状态输出，校验和错误与越界参数计 unmodeled。
bl0942.mjs: 上海贝岭 BL0942 免校准 UART 电能计量芯片（V1.04，默认 4800 bps）；支持 0x58+0xAA 23 字节全电参数数据包（0x55 帧头 + 24 位小端 I_RMS/V_RMS/I_FAST_RMS/有符号 WATT/CF_CNT + 16 位 FREQ + STATUS + 反码累加校验 ~(0x58+sum)）与 0x03..0x09 单寄存器读取，导出 voltage/current/activePower/energy 物理量与 published meter 遥测。

架构决策
- 每份描述符均为纯 JSON 数据（无函数、通过 JSON 往返测试），多型号差异用 models 表 + chipsByParam('model', ...) 表达。
- 所有可写物理量避开 define.mjs 的 SET_ENVELOPE 保留键，并统一通过 publishes/publisher 导出单事件类型的发布输出。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
