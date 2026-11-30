/**
 * [INPUT]: Existing sensor models, circuit validation and a manually clocked McuPort.
 * [OUTPUT]: E3 legacy-library companions: invalid physical inputs, absent I2C addresses,
 *           powered-off bus silence and recovery. These are model tests, not firmware tests.
 * [POS]: Complements models.firmware/published.firmware historical real-library evidence.
 * [PROTOCOL]: Update test/AGENTS.md when coverage changes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const cases = [
  {type:'tsl2591', address:0x29, bad:{ch0:-1}},
  {type:'vl6180x', address:0x29, bad:{mm:10001}},
  {type:'scd30', address:0x61, bad:{co2:40001}},
  {type:'mhz19', bad:{ppm:1000001}, command:[0xff,1,0x86,0,0,0,0,0,0x79]},
  {type:'pms5003', bad:{pm2_5:65536}},
  {type:'pms7003', bad:{pm2_5:65536}},
];
for (const c of cases) test('E3 model boundary: '+c.type+' rejects invalid input and is silent without power', async()=>{
  const pins=c.address?{sda:'SDA',scl:'SCL'}:{tx:'TX',rx:'RX'};
  const device={id:'d',type:c.type,pins};
  await assert.rejects(loadCircuit({devices:[{...device,...c.bad}]}),{code:'SIM_CIRCUIT_INVALID'});
  await assert.rejects(loadCircuit({devices:[device],stimuli:[{at:0,device:'d',action:'set',...c.bad}]}),{code:'SIM_CIRCUIT_INVALID'});
  let now=0; const received=[];
  const port=new McuPort({engine:'fake',caps:['i2c','uart','gpio-in','gpio-out','edges'],resolve:p=>p,
    hw:{nowUs:()=>now,input(){},i2cIndex:()=>0,uartIndex:()=>0,boot(){},halt(){},idleTo(){}},buses:{i2c:1,uart:1}});
  port.powered=true;
  port.uart[0].feed=byte=>{received.push(byte);return true;};
  const w=createWorld({circuit:await loadCircuit({devices:[device]}),port});
  const advance=us=>{const end=now+us;while(port.nextDueUs()<=end){now=port.nextDueUs();port.fireDue();}now=end;};
  const ack=address=>{const bus=port.i2c[0];bus.start();const yes=bus.connect(address,true);bus.stop();return Boolean(yes);};
  const query=()=>{for(const byte of c.command||[])port.uart[0].fromMcu(byte);advance(3e6);};
  if(c.address){assert.equal(ack(c.address),true);assert.equal(ack(c.address+1),false);}
  else {query();assert.ok(received.length>0,'powered sensor responds');}
  w.send({device:'d',power:false});w.pump();received.length=0;
  if(c.address)assert.equal(ack(c.address),false);
  else {query();assert.equal(received.length,0,'no delayed or new UART bytes while unpowered');}
  w.send({device:'d',power:true});w.pump();
  if(c.address)assert.equal(ack(c.address),true);
  else {query();assert.ok(received.length>0,'UART recovers after power cycle');}
});
