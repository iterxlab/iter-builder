/** NXP PCA9685 Rev.4 (16 April 2015), §§7.3–7.4, Tables 5–8.
 * 25 MHz nominal internal oscillator; per-channel 12-bit phase/duty, shared prescale,
 * STOP/ACK latches, full on/off, output inversion/structure and OE. External clock and address aliases are not modeled. */
const sleep = ['r.mode1', ['and', 0x10], ['bool']];
const ackUpdate = ['r.mode2', ['and', 8], ['bool']];
const internalClock = ['r.mode1', ['and', 0x40], ['not']];
const frequency = [25000000, ['div', ['r.prescale', ['add', 1]]], ['div', 4096]];
const high = ['r.mode2', ['and', 4], ['if', 1, null]];
const inverted = ['r.mode2', ['and', 0x10], ['bool']];
const enabled = ['pin.oe', ['ne', 1]];
const oeIdle = ['r.mode2', ['and', 3], ['eq', 0], ['if', 0, ['r.mode2', ['and', 3], ['eq', 1], ['if', high, null]]]];
const registers = { mode1: { reset: 0x11 }, mode2: { reset: 4 }, prescale: { reset: 30 }, ready: { reset: 0 }, origin: { reset: 0 } };
const pins = { oe: { kind: 'digital' } };
const state = { frequencyHz: frequency, sleeping: sleep, unmodeled: 'c.unmodeled' };
const published = { frequencyHz: ['number', 'Shared PWM frequency from the nominal internal oscillator.', 'Hz'], sleeping: ['boolean', 'Internal oscillator sleeping.'] };
const channelCommits = []; const map = [];
for (let n = 0; n < 16; n++) {
  const active = `active${n}`; const loaded = `loaded${n}`;
  registers[active] = { reset: 0x10000000 }; registers[loaded] = { reset: 0 };
  const packed = [`r.ch${n}_0`, ['or', [`r.ch${n}_1`, ['shl', 8]]], ['or', [`r.ch${n}_2`, ['shl', 16]]], ['or', [`r.ch${n}_3`, ['shl', 24]]]];
  const commit = [{ reg: active, set: packed }, { reg: loaded, set: 0 }];
  channelCommits.push(...commit);
  for (let b = 0; b < 4; b++) {
    const register = `ch${n}_${b}`; registers[register] = { reset: b === 3 ? 0x10 : 0 };
    map.push({ at: 6 + n * 4 + b, register, writable: b % 2 ? 0x1f : 0xff,
      onWrite: [{ reg: loaded, set: [`r.${loaded}`, ['or', 1 << b]] }, { if: [ackUpdate, ['if', [`r.${loaded}`, ['eq', 15]], false]], then: commit }] });
  }
  const on = [`r.${active}`, ['and', 4095]]; const off = [`r.${active}`, ['shr', 16], ['and', 4095]];
  const fullOff = [`r.${active}`, ['and', 0x10000000], ['bool']]; const fullOn = [`r.${active}`, ['and', 0x1000], ['bool']];
  const running = [internalClock, ['if', ['r.ready', ['bool'], ['if', [enabled, ['if', [fullOff, ['if', false, [fullOn, ['not']]]], false]], false]], false]];
  const normalLow = [inverted, ['if', high, 0]]; const normalHigh = [inverted, ['if', 0, high]];
  const idle = [internalClock, ['if', [enabled, ['if', ['r.ready', ['if', [fullOff, ['if', normalLow, [fullOn, ['if', normalHigh, normalLow]]]], 0]], oeIdle]], null]];
  pins[`out${n}`] = { kind: 'pwm', periodUs: [1000000, ['div', frequency]], originUs: 'r.origin', on: [on, ['div', 4096]], off: [off, ['div', 4096]], run: running, idle, high: normalHigh, low: normalLow };
  state[`duty${n}`] = [fullOff, ['if', 0, [fullOn, ['if', 100, [off, ['sub', on], ['add', 4096], ['and', 4095], ['mul', 100 / 4096]]]]]];
  published[`duty${n}`] = ['number', `Channel ${n} programmed active duty cycle.`, '%'];
}
map.unshift(
  { at: 0, register: 'mode1', onWrite: [
    { if: ['v', ['and', 0x40]], then: [{ unmodeled: 'PCA9685 external clock is not modeled' }] },
    { if: sleep, then: [{ stop: 'osc' }, { reg: 'ready', set: 0 }], else: [{ if: 'r.ready', then: [{ if: ['v', ['and', 0x80]], then: [{ reg: 'origin', set: 'now' }] }], else: [{ program: 'wake' }] }] },
    { reg: 'mode1', set: ['r.mode1', ['and', 0x7f]] },
  ] },
  { at: 1, register: 'mode2', writable: 0x1f },
  { at: 0xfe, register: 'prescale', writeWhen: sleep, onWrite: [{ reg: 'prescale', set: ['r.prescale', ['max', 3]] }] },
);
for (let b = 0; b < 4; b++) {
  const register = `all${b}`; registers[register] = { reset: b === 3 ? 0x10 : 0 };
  map.push({ at: 0xfa + b, register, writable: b % 2 ? 0x1f : 255, onWrite: Array.from({ length: 16 }, (_, n) => ({ reg: `ch${n}_${b}`, set: `r.${register}` })) });
}
export default {
  type: 'pca9685', title: 'NXP PCA9685 16-channel PWM controller',
  chips: ['PCA9685', 'PCA9685A', 'PCA9685PW', 'PCA9685BS'],
  datasheet: [{ name: 'NXP PCA9685', version: 'Rev.4, 16 April 2015', sections: ['7.3.1 MODE1', '7.3.2 MODE2', '7.3.3 LED output and PWM control', '7.3.4 ALL_LED registers', '7.3.5 PRE_SCALE', '7.4 OE', 'Table 1 (ordering information: PCA9685PW TSSOP28, PCA9685BS HVQFN28)'] }],
  address: { default: 0x40, allowed: Array.from({ length: 56 }, (_, i) => 0x40 + i) },
  registers, pins, protocol: 'register', pointer: { bytes: 1, incrementWhen: ['r.mode1', ['and', 0x20], ['bool']] }, map,
  measurements: { startup: { timeUs: 500, fields: {} } },
  programs: { wake: { start: 'osc', measure: 'startup', repeat: 'once', done: [{ reg: 'origin', set: 'now' }, { reg: 'ready', set: 1 }] } },
  onStop: [{ if: ackUpdate, else: channelCommits }],
  state, published: { kind: 'output', fields: published },
};
