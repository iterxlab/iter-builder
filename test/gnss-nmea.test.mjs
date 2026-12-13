/**
 * [INPUT]: gnss UART 设备的场景时钟、字节回调和 NMEA 0183 文本。
 * [OUTPUT]: 复核通用 GGA/RMC 的位置、定位失效、校验与断电行为。
 * [POS]: 只验场景到报文的接口，不声称 RTK 精度、罗盘、卫星跟踪或真实刷新率。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { gnss } from '../src/sim/devices/input/gnss.mjs';

test('generic NMEA board: changed fixes reach the UART, with no chip-specific sentences', () => {
  assert(gnss.params.model.check('nmea'));
  const jobs = [];
  let us = 0;
  const output = [];
  const params = Object.fromEntries(Object.entries(gnss.params).map(([k, v]) => [k, v.default]));
  const device = gnss.create({
    id: 'GN1', params: { ...params, model: 'nmea', baud: 38400, lat: -22.125, lon: 117.5 },
    nowUs: () => us, emit() {},
    uart(baud) { assert.equal(baud, 38400); return bytes => output.push(...bytes); },
    after(delay, fn) {
      const job = { due: us + delay, fn };
      jobs.push(job);
      return () => { job.cancelled = true; };
    },
  });
  function step(ms) {
    const end = us + ms * 1000;
    while (jobs.length && jobs.sort((a,b) => a.due - b.due)[0].due <= end) {
      const job = jobs.shift();
      us = job.due;
      if (!job.cancelled) job.fn();
    }
    us = end;
    return Buffer.from(output.splice(0)).toString('ascii');
  }
  const frames = step(1200).trim().split('\r\n');
  assert.equal(frames.length, 2);
  assert.match(frames[0], /^\$GNGGA,[^,]+,2207\.5000,S,11730\.0000,E,1,/);
  assert.match(frames[1], /^\$GNRMC,[^,]+,A,2207\.5000,S,11730\.0000,E,/);
  for (const f of frames) {
    const [line, checksum] = f.slice(1).split('*');
    assert.equal([...line].reduce((n, ch) => n ^ ch.charCodeAt(0), 0), Number.parseInt(checksum,16));
  }
  device.actions.set({ fix: false });
  assert.match(step(1000), /\$GNRMC,[^,]+,V,,,,,/);
  device.power(false);
  assert.equal(step(2000), '');
});
