/**
 * [INPUT]: 无依赖，全部是数据。依据：
 *          飞特 STS：Waveshare 文档站《ST Servo - Memory Table Explanation》（没有页码与版本号，2026-12-25 读取）；SCS：同站《SC Servo - Memory Table Explanation》；
 *          飞特产品规格书：STS3215 A/0（2020-04-10）p.3 空载 52 RPM@7.4 V、p.4 360°/4096；STS3032 A/0（2020-06-08）p.3 111 RPM@6 V、p.4 360°/4096；ST-3215-C046 A/0 p.5 106 RPM、p.7 360°/4096；
 *          SCS0009 A/0 p.3 100 RPM@6 V、p.4 300°/1024；SCS15 V1.0 p.1 0.16 s/60°@6 V、p.2 180°/1024；SCS215 V1.0 p.1 0.14 s/60°@7.4 V、p.2 300°/1024；
 *          ROBOTIS e-Manual 的 AX-12A、AX-18A、MX-28、XL330-M288、XL430-W250、XM430-W210、XC430-W150 各页的 Control Table 与 Specifications（网页，没有页码与版本号，2026-12-25 读取）。
 * [OUTPUT]: 对外提供 CHIPS（型号 → {chips, protocol, rangeDeg, steps, rpm, speedRpm?, bulkRead?, rows}）、PROTOCOLS（协议 → {bauds, eepromEnd, bigEndian?, chip 缺省型号}）。
 * [POS]: sim/devices/uart/bus-servo 的数据；寄存器一行 [地址, 字节数, 名字, 权限, 初值, 最小, 最大]，初值 null 表示手册没给值，读到时计 unmodeled。
 *        规格书只有舵机的量程与转速，没有逐型号的寄存器表：STS3215、STS3032 按 ST 表，SCS0009、SCS15、SCS215 按 SC 表，未核实。
 *        X 系列的型号后缀按表里列的那一款（XM430 是 W210，XC430 是 W150，XL330 是 M288）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const R = 'r'; const W = 'rw';
const BYTE = [0, 254];

/* 飞特两张表共有的一段：两种舵机只差端序、量程与 40 以后的布局 */
const feetechHead = (end, minLimit, maxLimit, steps) => [
  [0, 1, 'firmwareMajor', R, null], [1, 1, 'firmwareMinor', R, null], [2, 1, 'end', R, end], [3, 1, 'servoMajor', R, null], [4, 1, 'servoMinor', R, null],
  [5, 1, 'id', W, 1, 0, 253], [6, 1, 'baud', W, 0, 0, 7], [8, 1, 'statusLevel', W, 1, 0, 1],
  [9, 2, 'minLimit', W, minLimit, 0, steps - 1], [11, 2, 'maxLimit', W, maxLimit, 0, steps - 1],
  [13, 1, 'temperatureLimit', W, 70, 0, 100], [14, 1, 'maxVoltage', W, null, ...BYTE], [15, 1, 'minVoltage', W, 40, ...BYTE], [16, 2, 'maxTorque', W, 1000, 0, 1000],
  [18, 1, 'phase', W, null, ...BYTE], [19, 1, 'unloadCondition', W, null, ...BYTE], [20, 1, 'ledCondition', W, null, ...BYTE],
  [21, 1, 'gainP', W, null, ...BYTE], [22, 1, 'gainD', W, null, ...BYTE],
];
const feetechTail = [
  [56, 2, 'presentPosition', R, 0], [58, 2, 'presentSpeed', R, 0], [60, 2, 'load', R, null], [62, 1, 'voltage', R, null], [63, 1, 'temperature', R, null],
  [64, 1, 'registered', R, 0], [65, 1, 'status', R, 0], [66, 1, 'moving', R, 0],
];
const STS = [
  ...feetechHead(0, 0, 4095, 4096),
  [23, 1, 'gainI', W, 0, ...BYTE], [24, 1, 'startTorque', W, null, ...BYTE], [25, 1, 'integralLimit', W, 0, ...BYTE], [26, 1, 'deadZoneCw', W, 1, 0, 16], [27, 1, 'deadZoneCcw', W, 1, 0, 16],
  [28, 2, 'protectionCurrent', W, 511, 0, 2047], [30, 1, 'angleResolution', W, 1, 1, 128], [31, 2, 'offset', W, 0, 0, 8191], [33, 1, 'mode', W, 0, 0, 3],
  [34, 1, 'holdingTorque', W, 20, ...BYTE], [35, 1, 'protectionTime', W, 200, ...BYTE], [36, 1, 'overloadTorque', W, 80, ...BYTE], [37, 1, 'speedGainP', W, null, ...BYTE],
  [38, 1, 'overcurrentTime', W, 200, ...BYTE], [39, 1, 'speedGainI', W, null, ...BYTE],
  [40, 1, 'torque', W, 0, 0, 128], [41, 1, 'acceleration', W, 0, ...BYTE], [42, 2, 'goal', W, 0], [44, 2, 'pwmSpeed', W, 1000], [46, 2, 'speed', W, null], [48, 2, 'torqueLimit', W, 1000, 0, 1000], [55, 1, 'lock', W, 1, 0, 1],
  ...feetechTail, [67, 2, 'goalCopy', R, 0], [69, 2, 'current', R, null],
];
const SCS = [
  ...feetechHead(1, 20, 1003, 1024),
  [24, 2, 'startTorque', W, null, 0, 1000], [26, 1, 'deadZoneCw', W, 1, 0, 16], [27, 1, 'deadZoneCcw', W, 1, 0, 16],
  [37, 1, 'holdingTorque', W, 20, ...BYTE], [38, 1, 'protectionTime', W, 200, ...BYTE], [39, 1, 'overloadTorque', W, 80, ...BYTE],
  [40, 1, 'torque', W, 0, 0, 2], [42, 2, 'goal', W, 0, 0, 1023], [44, 2, 'time', W, 0, 0, 9999], [46, 2, 'speed', W, null, 0, 1000], [48, 1, 'lock', W, 1, 0, 1],
  ...feetechTail,
];

const dynamixel1 = ({ model, baud, steps, temperature, maxVoltage, maxTorque, extra }) => [
  [0, 2, 'model', R, model], [2, 1, 'firmware', R, null], [3, 1, 'id', W, 1, 0, 253], [4, 1, 'baud', W, baud, ...BYTE], [5, 1, 'returnDelay', W, 250, ...BYTE],
  [6, 2, 'minLimit', W, 0, 0, steps - 1], [8, 2, 'maxLimit', W, steps - 1, 0, steps - 1], [11, 1, 'temperatureLimit', W, temperature, 0, 100],
  [12, 1, 'minVoltage', W, 60, 50, 160], [13, 1, 'maxVoltage', W, maxVoltage, 50, 160], [14, 2, 'maxTorque', W, maxTorque, 0, 1023],
  [16, 1, 'statusLevel', W, 2, 0, 2], [17, 1, 'alarmLed', W, 36, 0, 127], [18, 1, 'shutdown', W, 36, 0, 127],
  [24, 1, 'torque', W, 0, 0, 1], [25, 1, 'led', W, 0, 0, 1],
  [30, 2, 'goal', W, null, 0, steps - 1], [32, 2, 'speed', W, null, 0, 2047], [34, 2, 'torqueLimit', W, maxTorque, 0, 1023],
  [36, 2, 'presentPosition', R, 0], [38, 2, 'presentSpeed', R, 0], [40, 2, 'load', R, null], [42, 1, 'voltage', R, null], [43, 1, 'temperature', R, null],
  [44, 1, 'registered', R, 0], [46, 1, 'moving', R, 0], [47, 1, 'lock', W, 0, 0, 1], ...extra,
];
const AX_EXTRA = [
  [26, 1, 'cwMargin', W, 1, 0, 255], [27, 1, 'ccwMargin', W, 1, 0, 255], [28, 1, 'cwSlope', W, 32, ...BYTE], [29, 1, 'ccwSlope', W, 32, ...BYTE], [48, 2, 'punch', W, 32, 32, 1023],
];
const MX_EXTRA = [
  [20, 2, 'multiTurnOffset', W, 0], [22, 1, 'resolutionDivider', W, 1, 1, 4], [26, 1, 'gainD', W, 0, ...BYTE], [27, 1, 'gainI', W, 0, ...BYTE], [28, 1, 'gainP', W, 32, ...BYTE],
  [48, 2, 'punch', W, 0, 0, 1023], [50, 2, 'tick', R, 0], [73, 1, 'acceleration', W, 0, ...BYTE],
];

const GAIN = [0, 16383];
const S32 = 'signed';
const xSeries = ({ model, maxBaud = 7, threshold = 10, temperature, volts: [low, high], voltsMin = low, velocityLimit, velocityMax = 1023, shutdown = 52, gains: [vi, vp, pd, pp], current, extra = [] }) => [
  [0, 2, 'model', R, model], [2, 4, 'modelInformation', R, null], [6, 1, 'firmware', R, null], [7, 1, 'id', W, 1, 0, 252], [8, 1, 'baud', W, 1, 0, maxBaud], [9, 1, 'returnDelay', W, 250, ...BYTE],
  [10, 1, 'driveMode', W, 0, 0, 13], [11, 1, 'mode', W, 3, 0, 16], [12, 1, 'shadowId', W, 255, 0, 255], [13, 1, 'protocolType', W, 2, 1, 22],
  [20, 4, 'homingOffset', W, 0, -1044479, 1044479, S32], [24, 4, 'movingThreshold', W, threshold, 0, 1023], [31, 1, 'temperatureLimit', W, temperature, 0, 100],
  [32, 2, 'maxVoltage', W, high, voltsMin, high], [34, 2, 'minVoltage', W, low, voltsMin, high], [36, 2, 'pwmLimit', W, 885, 0, 885],
  ...(current ? [[38, 2, 'currentLimit', W, current, 0, current], [102, 2, 'goalCurrent', W, null]] : []),
  [44, 4, 'velocityLimit', W, velocityLimit, 0, velocityMax], [48, 4, 'maxLimit', W, 4095, 0, 4095], [52, 4, 'minLimit', W, 0, 0, 4095], [60, 1, 'startup', W, 0, 0, 3], ...extra, [63, 1, 'shutdown', W, shutdown, 0, 63],
  [64, 1, 'torque', W, 0, 0, 1], [65, 1, 'led', W, 0, 0, 1], [68, 1, 'statusLevel', W, 2, 0, 2], [69, 1, 'registered', R, 0], [70, 1, 'hardwareError', R, 0],
  [76, 2, 'velocityGainI', W, vi, ...GAIN], [78, 2, 'velocityGainP', W, vp, ...GAIN], [80, 2, 'gainD', W, pd, ...GAIN], [82, 2, 'gainI', W, 0, ...GAIN], [84, 2, 'gainP', W, pp, ...GAIN], [88, 2, 'feedforward2', W, 0, ...GAIN], [90, 2, 'feedforward1', W, 0, ...GAIN],
  [98, 1, 'watchdog', W, 0, 0, 127], [100, 2, 'goalPwm', W, null], [104, 4, 'goalVelocity', W, null], [108, 4, 'acceleration', W, 0, 0, 32767], [112, 4, 'speed', W, 0, 0, 32767], [116, 4, 'goal', W, null, -1048575, 1048575, S32],
  [120, 2, 'tick', R, 0], [122, 1, 'moving', R, 0], [123, 1, 'movingStatus', R, 0], [124, 2, 'presentPwm', R, null], [126, 2, 'load', R, null],
  [128, 4, 'presentSpeed', R, 0], [132, 4, 'presentPosition', R, 0], [136, 4, 'velocityTrajectory', R, 0], [140, 4, 'positionTrajectory', R, 0], [144, 2, 'voltage', R, null], [146, 1, 'temperature', R, null], [147, 1, 'backupReady', R, null],
];

const magnetic = { rangeDeg: 360, steps: 4096 };
const chip = (name, protocol, data, rows) => ({ chips: [name], protocol, ...data, rows });
const AX = { rangeDeg: 300, steps: 1024 };
export const CHIPS = {
  sts3215: chip('STS3215', 'feetech-sts', { ...magnetic, rpm: 52 }, STS),
  sts3032: chip('STS3032', 'feetech-sts', { ...magnetic, rpm: 111 }, STS),
  st3215: chip('ST3215', 'feetech-sts', { ...magnetic, rpm: 106 }, STS),
  scs0009: chip('SCS0009', 'feetech-scs', { rangeDeg: 300, steps: 1024, rpm: 100 }, SCS),
  scs15: chip('SCS15', 'feetech-scs', { rangeDeg: 180, steps: 1024, rpm: 10 / 0.16 }, SCS),
  scs215: chip('SCS215', 'feetech-scs', { rangeDeg: 300, steps: 1024, rpm: 10 / 0.14 }, SCS),
  'ax-12a': chip('AX-12A', 'dynamixel-1', { ...AX, rpm: 59, speedRpm: 0.111 }, dynamixel1({ model: 12, baud: 1, steps: 1024, temperature: 70, maxVoltage: 140, maxTorque: 1023, extra: AX_EXTRA })),
  'ax-18a': chip('AX-18A', 'dynamixel-1', { ...AX, rpm: 97, speedRpm: 0.111 }, dynamixel1({ model: 18, baud: 1, steps: 1024, temperature: 75, maxVoltage: 140, maxTorque: 983, extra: AX_EXTRA })),
  'mx-28': chip('MX-28', 'dynamixel-1', { ...magnetic, rpm: 55, speedRpm: 0.114, bulkRead: true }, dynamixel1({ model: 29, baud: 34, steps: 4096, temperature: 80, maxVoltage: 160, maxTorque: 1023, extra: MX_EXTRA })),
  xl330: chip('XL330', 'dynamixel-2', { ...magnetic, rpm: 103 }, xSeries({ model: 1200, maxBaud: 6, temperature: 70, volts: [35, 70], voltsMin: 31, velocityLimit: 445, velocityMax: 2047, shutdown: 53, gains: [1600, 180, 0, 400], current: 1750, extra: [[62, 1, 'pwmSlope', W, 140, 1, 255]] })),
  xl430: chip('XL430', 'dynamixel-2', { ...magnetic, rpm: 57 }, xSeries({ model: 1060, temperature: 72, volts: [60, 140], velocityLimit: 265, gains: [1000, 100, 4000, 640] })),
  xm430: chip('XM430', 'dynamixel-2', { ...magnetic, rpm: 77 }, xSeries({ model: 1030, temperature: 80, volts: [95, 160], velocityLimit: 330, gains: [1920, 100, 0, 800], current: 1193 })),
  xc430: chip('XC430', 'dynamixel-2', { ...magnetic, rpm: 106 }, xSeries({ model: 1070, threshold: 20, temperature: 80, volts: [60, 160], velocityLimit: 460, gains: [1920, 100, 0, 460] })),
};

const FEETECH_BAUDS = { 0: 1e6, 1: 500000, 2: 250000, 3: 128000, 4: 115200, 5: 76800, 6: 57600, 7: 38400 };
export const PROTOCOLS = {
  'feetech-sts': { bauds: FEETECH_BAUDS, eepromEnd: 40, chip: 'sts3215' },
  'feetech-scs': { bauds: FEETECH_BAUDS, eepromEnd: 40, bigEndian: true, chip: 'scs0009' },
  'dynamixel-1': { bauds: { 1: 1e6, 3: 500000, 4: 400000, 7: 250000, 9: 200000, 16: 115200, 34: 57600, 103: 19200, 207: 9600 }, eepromEnd: 24, chip: 'ax-12a' },
  'dynamixel-2': { bauds: { 0: 9600, 1: 57600, 2: 115200, 3: 1e6, 4: 2e6, 5: 3e6, 6: 4e6, 7: 4.5e6 }, eepromEnd: 64, chip: 'xl430' },
};
