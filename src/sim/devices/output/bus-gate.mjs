/**
 * [INPUT]: Enable and optional logical supply-valid pins, plus the device power switch.
 * [OUTPUT]: A shared connectivity gate for devices whose circuit entries name this gate in gatedBy.
 * [POS]: Transaction-level I2C/SPI isolation. Supply-valid pins are digital controls in a fixture.
 * [PROTOCOL]: Keep the circuit contract and bus-gate regression in sync.
 */
import { oneOf } from '../define.mjs';

export const busGate = {
  type: 'bus-gate', needs: ['gpio-out'], pins: [], optionalPins: ['enable', 'supplyA', 'supplyB'],
  params: { enableLevel: oneOf(['high', 'low'], 'high'), enablePull: oneOf(['none', 'down'], 'none') },
  observations: [{ path: 'connected', type: 'boolean', unit: null }],
  create(io) {
    const controls = ['enable', 'supplyA', 'supplyB'].filter((pin) => io.has(pin));
    const listeners = [];
    let powered = true;
    const active = io.params.enableLevel === 'low' ? 0 : 1;
    if (io.has('enable') && io.params.enablePull === 'down') io.wirePull('enable', 0);
    const enabled = () => powered && controls.every((pin) => io.level(pin) === (pin === 'enable' ? active : 1));
    let connected = enabled();
    const state = () => ({ connected });
    const update = () => {
      const next = enabled();
      if (next === connected) return;
      connected = next;
      for (const listener of listeners) listener(connected);
      io.emit('bus-gate', state());
    };
    for (const pin of controls) io.onPin(pin, update);
    return {
      state,
      connected: () => connected,
      listen: (listener) => listeners.push(listener),
      power: (on) => { powered = on; update(); },
    };
  },
};
