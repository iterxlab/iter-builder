/**
 * [INPUT]: Pinned mainstream sensor libraries and UNO/C3 firmware fixtures.
 * [OUTPUT]: E3 physical values, changed scene, absent address and HWSPI bypass rejection. Every case runs on UNO; ESP32-C3 runs only what UNO
 *           cannot (ICM20689: the library needs C++14) and the Arduino_GFX HWSPI rejection. The other C3 halves are not run: the models are proven
 *           on UNO and the C3 shim's Wire/SPI call shapes keep one representative each (test/sim/CLAUDE.md).
 * [POS]: Opt-in real-firmware regression; ITERB_E2E=1, one worker.
 * [PROTOCOL]: Update test/AGENTS.md when coverage changes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';

const enabled = process.env.ITERB_E2E === '1';
const boards = [
  { label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', pins: {sda:'A4',scl:'A5'} },
  { label: 'C3', fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', pins: {sda:'GPIO8',scl:'GPIO9'} },
];
const common = ['Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'];
// Physical input limits, distinct from register saturation exercised by the IMUs.
const outsideScene = {
  bmp280:{pressure:1101},bme680:{humidity:101},ina226:{volts:37},ina231:{volts:29},
  lis3dh:{x:101},hmc5883l:{x:101},qmc5883l:{x:101},
  sgp30:{eco2:60001},scd40:{temperature:-11},scd41:{temperature:61},
  mpu6500:{ax:101},mpu9250:{ax:101},icm20689:{ax:101},
};
const cases = [
  ...['mpu6500','mpu9250'].map(type=>({type, libs:['MPU9250_WE@1.2.17'],
    initial:{ax:0.25,ay:-0.5,az:1,gx:90,temperature:25},
    change:{ax:3,ay:-3,az:0.5,gx:-90,temperature:-10},
    // Signed 16-bit acceleration saturates at the configured +/-2g range.
    // Datasheet gyro sensitivity is 131 codes/(deg/s); MPU9250_WE converts with 250/32768.
    first:[0.25,-0.5,1,90*131*250/32768,25],second:[32767/16384,-2,0.5,-90*131*250/32768,-10],
    tolerance:[0.00007,0.00007,0.00007,0.01,0.005],right:'0x68',wrong:'0x69' })),
  { type:'lis3dh', libs:['Adafruit LIS3DH@1.3.0',...common], initial:{x:0.25,y:-0.5,z:1},
    change:{x:-1,y:0.125,z:0.5},first:[0.25,-0.5,1],second:[-1,0.125,0.5],
    tolerance:[0.002,0.002,0.002],right:'0x18',wrong:'0x19' },
  { type:'hmc5883l', libs:['Adafruit HMC5883 Unified@1.2.4',...common], initial:{x:0.2,y:-0.3,z:0.4},
    // HMC5883L datasheet gain 1090 codes/G. This library uses legacy 1100 XY / 980 Z calibration.
    // Verify its actual conversion without changing the silicon model to the library's coefficients.
    change:{x:-0.1,y:0.5,z:-0.2},first:[218/1100*100,-327/1100*100,436/980*100],
    second:[-109/1100*100,545/1100*100,-218/980*100],
    tolerance:[0.15,0.15,0.15],right:'0x1e',wrong:'0x1f' },
  { type:'qmc5883l', libs:['QMC5883LCompass@1.2.3'], initial:{x:0.2,y:-0.3,z:0.4},
    change:{x:-0.1,y:0.5,z:-0.2},first:[2400,-3600,4800],second:[-1200,6000,-2400],
    tolerance:[1,1,1],right:'0x0d',wrong:'0x0e' },
  { type:'sgp30', libs:['Adafruit SGP30 Sensor@2.0.3',...common],
    initial:{eco2:800,tvoc:120,h2:12000,ethanol:18000},change:{eco2:1400,tvoc:250,h2:11000,ethanol:20000},
    first:[800,120,12000,18000],second:[1400,250,11000,20000],
    tolerance:[0,0,0,0],right:'0x58',wrong:'0x59',duration:'20s' },
  ...['scd40','scd41'].map(type=>({ type,sketch:'scd4x',
    libs:['Sensirion I2C SCD4x@1.1.0','Sensirion Core@0.7.3'],
    initial:{co2:800,temperature:25,humidity:50,selfHeating:0},change:{co2:1400,temperature:-10,humidity:100},
    first:[800,25,50],second:[1400,-10,100],tolerance:[0,0.004,0.002],
    right:'0x62',wrong:'0x63',duration:'13s' })),
  { type:'bmp280', libs:['Adafruit BMP280 Library@3.0.0',...common],
    initial:{temperature:25.08,pressure:1006.53}, change:{temperature:-10,pressure:800},
    first:[25.08,100653], second:[-10,80000], tolerance:[0.011,2], right:'0x76', wrong:'0x77' },
  { type:'bme680', libs:['Adafruit BME680 Library@2.0.6',...common],
    initial:{address:0x76,temperature:25,pressure:1000,humidity:50,gas:100000},
    change:{temperature:-10,pressure:800,humidity:100,gas:200000},
    first:[25,100000,50,100000], second:[-10,80000,100,200000],
    tolerance:[0.02,3,0.1,600], right:'0x76',wrong:'0x77' },
  { type:'ina226', libs:['INA226@0.6.6'], initial:{volts:12,amps:0.2,ohms:0.1},
    change:{volts:24,amps:-0.2}, first:[12,0.02,0.2],second:[24,-0.02,-0.2],
    tolerance:[0.0013,0.000003,0.0001],right:'0x40',wrong:'0x41' },
];
/* INA231A（SBOS644D）：寄存器 00h..07h、LSB 与转换时间与 INA226 相同；Library Manager 没有 INA231 库，INA226 驱动按同一寄存器表读它 */
cases.push({ ...cases.find(c=>c.type==='ina226'), type:'ina231', sketch:'ina226' });
/* ICM-20689（DS-000114 Rev 2.2）：16384 LSB/g、131 LSB/(°/s)、温度码 = (T − 25) × 326.8；ICM20689 1.1.3 用 G = 9.807、量程/32767.5 换算，温度按 333.87 与 21 °C 反算 */
{
  /* 库把芯片轴转到自己的坐标：x = 芯片 Y、y = 芯片 X、z = −芯片 Z（tX/tY/tZ），温度 = (码 − 21)/333.87 + 21；库头文件用 C++14 数字分隔符，avr-gcc gnu++11 编不过，只跑 C3 */
  const G = 9.807; const mss = (g) => Math.round(g * 16384) * G * 2 / 32767.5; const rads = (dps) => Math.round(dps * 131) * 250 / 32767.5 * Math.PI / 180;
  const temp = (t) => (Math.round((t - 25) * 326.8) - 21) / 333.87 + 21;
  cases.push({ type:'icm20689', libs:['ICM20689@1.1.3'], boards:['C3'], initial:{ax:0.25,ay:-0.5,az:1,gy:90,temperature:30}, change:{ax:1.5,ay:-1.75,az:0.5,gy:-45,temperature:-10},
    first:[mss(-0.5),mss(0.25),-mss(1),rads(90),temp(30)], second:[mss(-1.75),mss(1.5),-mss(0.5),rads(-45),temp(-10)],
    tolerance:[0.0005,0.0005,0.0005,0.0001,0.002], right:'0x68', wrong:'0x69' });
}
for (const type of ['bmp280','bme680']) {
  const base=cases.find(c=>c.type===type);
  const {address,...initial}=base.initial;
  cases.push({...base,type:type+'-spi',sketch:type+'_spi',initial,spi:true});
  outsideScene[type+'-spi']=outsideScene[type];
}
cases.push({type:'bme280-spi',sketch:'bme280_spi',spi:true,libs:['Adafruit BME280 Library@2.3.0',...common],
  initial:{temperature:25.08,pressure:1006.53,humidity:50},change:{temperature:-10,pressure:800,humidity:100},
  first:[25.08,100653,50],second:[-10,80000,100],tolerance:[0.011,2,0.05]});
outsideScene['bme280-spi']={humidity:101};
/* 每个用例默认只跑 UNO（c.boards 缺省为 ['UNO']），ICM20689 只跑 C3 */
for (const board of boards) for (const c of cases.filter((c)=>(c.boards ?? ['UNO']).includes(board.label))) {
  test(board.label+': E3 closeout '+c.type+' real library reads changed physical values and rejects absent address', {skip:!enabled}, async()=>{
    const scd = ['scd40','scd41'].includes(c.type);
    const sketch=c.sketch||c.type;
    const libs=c.libs;
    const values=c;
    const pin=n=>(board.label==='UNO'?'D':'GPIO')+n;
    const pins=c.spi?{mosi:pin(board.label==='UNO'?11:6),miso:pin(board.label==='UNO'?12:5),sck:pin(board.label==='UNO'?13:4),cs:pin(10)}:board.pins;
    const device={id:'part',type:c.type,pins,...c.initial};
    await assert.rejects(loadCircuit({devices:[{...device,...outsideScene[c.type]}]}),{code:'SIM_CIRCUIT_INVALID'});
    await assert.rejects(loadCircuit({devices:[device],stimuli:[{at:0,device:'part',action:'set',...outsideScene[c.type]}]}),{code:'SIM_CIRCUIT_INVALID'});
    const ctx=await createContext({quiet:true});
    const control={}; let output=''; let changed=false;
    const r=await simulate(ctx,{
      sketch:fileURLToPath(new URL('./sketches/e3_'+sketch+'/',import.meta.url)),
      fqbn:board.fqbn,platformVersion:board.platformVersion,lockedLibraries:libs,duration:c.duration||'5s',until:'E3 done',control,
      onSerial(chunk) { output+=chunk; if (!changed && /first [^\r\n]+[\r\n]/.test(output)) {
        changed=true; control.send({device:'part',action:'set',...c.change});
      }},
      circuit:{devices:c.spi?[device]:[device,{id:'bus',type:'i2c-monitor',pins:board.pins}]},
    });
    assert.equal(r.stoppedBy,'until',r.serial+'\n'+JSON.stringify(r)); assert.ok(changed,r.serial+'\n'+JSON.stringify(r));
    for (const tag of ['first','second']) {
      const line=r.serial.split(/\r?\n/).find(l=>l.startsWith(tag+' '));
      assert.ok(line,r.serial); const actual=line.split(' ').slice(1).map(Number);
      assert.equal(actual.length,values[tag].length,r.serial);
      values[tag].forEach((expected,i)=>assert.ok(Math.abs(actual[i]-expected)<=c.tolerance[i],
        tag+' '+i+': '+actual[i]+' expected '+expected+' +/- '+c.tolerance[i]+'\n'+r.serial));
    }
    if(!c.spi){
      const addresses=r.devices.bus.state.addresses;
      assert.ok(addresses[c.right]?.acked>0);
      assert.ok(addresses[c.wrong]?.nacked>0);
    }
    assert.equal(r.devices.part.level,'device');
    if(c.type==='hmc5883l') assert.deepEqual(r.devices.part.state.raw,{x:-109,y:545,z:-218});
    if(scd) {
      // Datasheet raw words (Table 11): -10 °C -> (35/175)*65535 = 13107, 100 %RH -> 65535.
      assert.deepEqual(r.devices.part.state.raw,{co2:1400,temperature:13107,humidity:65535});
      assert.equal(r.devices.part.state.rejected,0,r.serial);
    }
  });
}


for(const board of boards.filter((b)=>b.label==='UNO')) test(board.label+': E3 closeout ili9488 real SPI library preserves edge pixels and ignores off-panel/unpowered writes',{skip:!enabled},async()=>{
  const ctx=await createContext({quiet:true}); const control={}; let output=''; let off=false; let on=false; const frames=[];
  const pin=n=>(board.label==='UNO'?'D':'GPIO')+n;
  const r=await simulate(ctx,{
    sketch:fileURLToPath(new URL('./sketches/e3_ili9488/',import.meta.url)),fqbn:board.fqbn,platformVersion:board.platformVersion,
    lockedLibraries:['GFX Library for Arduino@1.6.9'],duration:'5s',until:'E3 done',control,
    onSerial(chunk){output+=chunk;
      if(!off && /painted\r?\n/.test(output)){off=true;control.send({device:'part',power:false});}
      if(!on && /off attempt\r?\n/.test(output)){on=true;control.send({device:'part',power:true});}
    },
    onDeviceEvent(e){if(e.device==='part'&&e.kind==='frame')frames.push(e);},
    circuit:{devices:[{id:'part',type:'ili9488',pins:{mosi:pin(board.label==='UNO'?11:6),sck:pin(board.label==='UNO'?13:4),cs:pin(10),dc:pin(7),rst:pin(3)}}]},
  });
  assert.equal(r.stoppedBy,'until',r.serial); assert.ok(off&&on,r.serial);
  const expected=pixels=>{const b=Buffer.alloc(320*480*2);for(const [x,y,v]of pixels)b.writeUInt16BE(v,(y*320+x)*2);return b;};
  const frameSummary=frames.map(e=>{const b=Buffer.from(e.data.data,'base64');const nonzero=[];
    for(let i=0;i<b.length;i+=2)if(b.readUInt16BE(i)&&nonzero.length<12)nonzero.push([i/2,b.readUInt16BE(i)]);
    return {us:e.us,on:e.data.on,width:e.data.width,height:e.data.height,nonzero};});
  // Arduino_GFX rotation 0 sets MADCTL.MX; the normal-mounted physical frame mirrors X.
  assert.ok(frames.some(e=>e.data.on&&Buffer.from(e.data.data,'base64').equals(expected([[319,0,0xf800],[0,479,0x07e0]]))),
    'first frame '+JSON.stringify({frames:frameSummary,colmod:r.devices.part.state.colmod,serial:r.serial}));
  assert.deepEqual(Buffer.from(r.devices.part.state.frame.data,'base64'),expected([[318,1,0x001f],[1,478,0xffff]]));
  assert.equal(r.devices.part.state.colmod&7,6);
});

test('C3: Arduino_GFX default HWSPI is rejected before silently returning an empty ILI9488 frame',{skip:!enabled},async()=>{
  const ctx=await createContext({quiet:true});
  await assert.rejects(simulate(ctx,{
    sketch:fileURLToPath(new URL('./sketches/e3_ili9488_hwspi/',import.meta.url)),
    fqbn:'esp32:esp32:esp32c3',platformVersion:'3.3.12',lockedLibraries:['GFX Library for Arduino@1.6.9'],duration:'1s',
    circuit:{devices:[{id:'panel',type:'ili9488',pins:{mosi:'GPIO6',sck:'GPIO4',cs:'GPIO10',dc:'GPIO7',rst:'GPIO3'}}]},
  }),e=>{
    assert.equal(e.code,'SIM_DEVICE_UNSUPPORTED');
    assert.equal(e.details.driver,'arduino-gfx-hwspi');
    assert.deepEqual(e.details.devices,['panel']);
    assert.deepEqual(e.details.symbols,['_ZN13Arduino_HWSPI5beginEla']);
    return true;
  });
});
