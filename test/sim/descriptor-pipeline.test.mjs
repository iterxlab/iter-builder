/**
 * [INPUT]: scripts/descriptor-pipeline/check.mjs 的 audit() 与 desktopRows()，described/engine 的 compileDescriptor 与 described/index 的 DESCRIPTORS，设备目录 describeDevices()。
 * [OUTPUT]: 离线回归：账本 ledger.json 与仓库一致——每个 done / wip 描述文件能编译、声明 chips、引用带版本与 URL 的数据手册、有单元测试组与固件用例与 sketch，
 *           done 的 UNO 固件通过，拒绝的芯片写了理由与去处，同一型号不被两台设备声明；桌面对照行与目录 chips 一致（chipsBy 按地址时只留该型号的地址）；
 *           每份内置描述文件都声明 chips，原先只在桌面手写表里的型号都已声明、近亲（SHT21S、PCF8574A、SI7021 等）不声明；SHT4x / MCP4725 订货型号定地址；描述文件 chipsBy 只能按地址分。
 * [POS]: test/sim 的描述文件流水线门槛，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { audit, desktopRows } from '../../scripts/descriptor-pipeline/check.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';

test('descriptor pipeline ledger is consistent with the descriptors, tests and sketches', () => {
  const { problems } = audit();
  assert.deepEqual(problems, []);
});

test('desktop rows name only catalog chips of the same device type', () => {
  const catalog = new Map(describeDevices().map((d) => [d.type, d]));
  for (const row of desktopRows()) {
    assert.ok(catalog.get(row.type)?.chips.includes(row.chip), `${row.chip} → ${row.type}`);
    assert.equal(row.bus === 'i2c', row.addresses.length > 0, `${row.chip}: I2C rows carry addresses`);
  }
});

/* 原先依赖宿主手写表绑定的型号，现在统一由描述文件的 chips 声明 */
const FORMERLY_DESKTOP_ONLY = {
  sht3x: ['SHT30', 'SHT31', 'SHT35', 'SHT31-DIS-B', 'GXHT30'], tmp102: ['TMP102', 'TMP102AIDRLR'], bh1750: ['BH1750FVI'],
  max31865: ['MAX31865', 'MAX31865ATP+T', 'MAX31865AAP+'], pcf8574: ['PCF8574', 'PCF8574T', 'PCF8574DWR'], mcp23017: ['MCP23017'],
  pca9685: ['PCA9685', 'PCA9685PW'], mcp4725: ['MCP4725', 'MCP4725A1'], sht4x: ['SHT40', 'SHT41', 'SHT43', 'SHT45', 'SHT40-AD1B'],
  sht2x: ['SHT20', 'SHT21', 'SHT25'], htu21d: ['HTU21D', 'HTU21DF'], hdc1080: ['HDC1080', 'HDC1080DMBR'], ads1115: ['ADS1115', 'ADS1115IDGSR'], ads1015: ['ADS1015'],
  ina3221: ['INA3221', 'INA3221AIRGVR'], adxl345: ['ADXL345', 'ADXL345BCCZ'], sgp40: ['SGP40'],
};
/* 数据手册不同（另一地址族、另一输出、另一器件、少一路功能）或订货表没有的近亲：任何设备都不声明 */
const RELATIVES = ['SHT21S', 'PCF8574A', 'PCF8574AT', 'SI7021', 'ADS1113', 'ADS1114', 'ADS1013', 'ADS1014', 'SGP41', 'SHT40-AD2B', 'SHT41-BD1B', 'SHT45-CD1F', 'MCP23S17'];

test('every built-in descriptor declares its chips; the chips the desktop used to bind by hand are declared, close relatives are not', () => {
  const catalog = describeDevices();
  const byType = new Map(catalog.map((d) => [d.type, d]));
  for (const [type, d] of Object.entries(DESCRIPTORS)) {
    assert.ok(d.chips?.length, `${type} declares chips`);
    const device = byType.get(type) ?? byType.get(`${type}-spi`);
    assert.deepEqual(device.chips, d.chips, `${type}: catalog chips`);
  }
  for (const [type, chips] of Object.entries(FORMERLY_DESKTOP_ONLY)) for (const chip of chips) assert.ok(byType.get(type).chips.includes(chip), `${chip} → ${type}`);
  assert.deepEqual(byType.get('adxl345-spi').chips, byType.get('adxl345').chips, 'the SPI device of the same descriptor covers the same chips');
  const claimed = catalog.flatMap((d) => d.chips);
  for (const chip of RELATIVES) assert.ok(!claimed.includes(chip), `${chip} is not declared by any device`);
  for (const chip of Object.values(DESCRIPTORS).flatMap((d) => d.chips)) {
    assert.equal(catalog.filter((d) => d.chips.includes(chip) && !d.type.endsWith('-spi')).length, 1, `${chip} is declared by one device`);
  }
});

test('SHT4x and MCP4725: the order code fixes the I2C address (chipsBy by address); a bare part number covers the addresses it ships with', () => {
  const byType = new Map(describeDevices().map((d) => [d.type, d]));
  const addresses = (type, chip) => Object.entries(byType.get(type).chipsBy.values).filter(([, chips]) => chips.includes(chip)).map(([a]) => a);
  const sht4x = byType.get('sht4x');
  assert.equal(sht4x.chipsBy.param, 'address');
  /* Datasheet SHT4x v7.3 表 11（第 7 位 A/B/C）与表 12（订货选项） */
  assert.deepEqual(addresses('sht4x', 'SHT40-AD1B'), ['0x44']);
  assert.deepEqual(addresses('sht4x', 'SHT40-AD1B-R3'), ['0x44']);
  assert.deepEqual(addresses('sht4x', 'SHT40-BD1B'), ['0x45']);
  assert.deepEqual(addresses('sht4x', 'SHT43-BDCB'), ['0x45']);
  assert.deepEqual(addresses('sht4x', 'SHT40-CD1B'), ['0x46']);
  assert.deepEqual(addresses('sht4x', 'SHT40'), ['0x44', '0x45', '0x46']);
  assert.deepEqual(addresses('sht4x', 'SHT43'), ['0x44', '0x45']);
  assert.deepEqual(addresses('sht4x', 'SHT41'), ['0x44'], 'SHT41 is only ordered as -A (0x44)');
  assert.deepEqual(addresses('sht4x', 'SHT45'), ['0x44']);
  /* MCP4725 DS22039D：地址选项 A0..A3 = A2 A1 出厂烧定，A0 位取 A0 脚 */
  assert.deepEqual(addresses('mcp4725', 'MCP4725A0'), ['0x60', '0x61']);
  assert.deepEqual(addresses('mcp4725', 'MCP4725A1'), ['0x62', '0x63']);
  assert.deepEqual(addresses('mcp4725', 'MCP4725A3'), ['0x66', '0x67']);
  assert.equal(addresses('mcp4725', 'MCP4725').length, 8);
  /* 桌面对照行按 chipsBy 只留这个型号的地址 */
  const rows = desktopRows({ chips: [{ status: 'done', type: 'sht4x' }, { status: 'done', type: 'mcp4725' }] });
  const row = (chip) => rows.find((r) => r.chip === chip).addresses;
  assert.deepEqual(row('SHT40-BD1B'), [0x45]);
  assert.deepEqual(row('SHT40'), [0x44, 0x45, 0x46]);
  assert.deepEqual(row('MCP4725A1'), [0x62, 0x63]);
});

test('chipsBy on a descriptor must split by address: one key per allowed address, chips in chips, chips = the union', () => {
  const base = { ...DESCRIPTORS.sht4x };
  const problems = (chipsBy, chips = ['A', 'B']) => compileDescriptor({ ...base, chips, chipsBy }).problems;
  assert.deepEqual(problems({ param: 'address', values: { '0x44': ['A'], '0x45': ['A', 'B'], '0x46': ['A'] } }), []);
  assert.ok(problems({ param: 'chip', values: { '0x44': ['A'], '0x45': ['B'], '0x46': ['A'] } }).some((p) => p.includes('param: "address"')));
  assert.ok(problems({ param: 'address', values: { '0x44': ['A'], '0x45': ['B'] } }).some((p) => p.includes('one key per allowed address')));
  assert.ok(problems({ param: 'address', values: { '0x44': ['A'], '0x45': ['C'], '0x46': ['A'] } }).some((p) => p.includes('chips that are in chips')));
  assert.ok(problems({ param: 'address', values: { '0x44': ['B'], '0x45': ['A'], '0x46': ['A'] } }).some((p) => p.includes('union')));
  assert.ok(problems({ param: 'address', values: { '0x44': ['A'], '0x45': ['A'], '0x46': ['A'] } }).some((p) => p.includes('union')), 'B is in chips but under no address');
});
