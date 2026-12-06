/**
 * [INPUT]: Compiled pin expressions, device IO, expression/effect callbacks.
 * [OUTPUT]: Descriptor pin driver: digital strong/weak levels, phased PWM and ADC voltage.
 * [POS]: No chip names or register addresses; all electrical choices are descriptor data.
 * [PROTOCOL]: Update described/AGENTS.md when changing this contract.
 */
export function descriptorPins(defs, io, val, effects) {
  const entries = Object.entries(defs).map(([key, def]) => ({
    key, def, wired: io.has(key),
    out: { level: null, pull: null, signature: null, cancel: null, hasPwm: false, run: false, idle: null, period: 0, origin: 0, on: 0, off: 0, high: 0, low: 0 },
  }));
  const outputs = new Map(entries.map((e) => [e.key, e.out]));
  let powered = false; let syncing = false;
  const put = (key, wired, out, level, pull = null, us) => {
    const changed = out.level !== level || out.pull !== pull;
    const levelChanged = out.level !== level;
    const pullChanged = out.pull !== pull;
    out.level = level; out.pull = pull;
    if (wired) { if (pullChanged) io.wirePull(key, pull); if (levelChanged) io.drive(key, level, us); }
    if (changed) io.mark();
  };
  const read = (key) => defs[key].kind === 'analog' ? outputs.get(key).signature
    : io.has(key) ? io.level(key) : (outputs.get(key).level ?? outputs.get(key).pull);
  const pwm = (key, wired, out, def) => {
    const run = powered && Boolean(val(def.run));
    const idle = powered ? val(def.idle) : null;
    const period = val(def.periodUs); const origin = val(def.originUs);
    const on = val(def.on) * period; const off = val(def.off) * period;
    const high = val(def.high); const low = val(def.low);
    if (out.hasPwm && out.run === run && out.idle === idle && out.period === period && out.origin === origin
      && out.on === on && out.off === off && out.high === high && out.low === low) return;
    out.hasPwm = true; out.run = run; out.idle = idle; out.period = period; out.origin = origin;
    out.on = on; out.off = off; out.high = high; out.low = low;
    out.cancel?.(); out.cancel = null;
    if (!run) { put(key, wired, out, idle); return; }
    if (!(Number.isFinite(period) && period > 0 && on >= 0 && on < period && off >= 0 && off < period)) throw new Error(`invalid descriptor PWM at ${key}`);
    const phase = ((io.nowUs() - origin) % period + period) % period;
    const active = on < off ? phase >= on && phase < off : on > off && (phase >= on || phase < off);
    put(key, wired, out, active ? high : low);
    if (on === off) return;
    const arm = () => {
      const now = io.nowUs();
      const next = (offset) => {
        let at = origin + (Math.floor((now - origin - offset) / period) + 1) * period + offset;
        if (at <= now) at += period;
        return at;
      };
      const rise = next(on); const fall = next(off); const at = Math.min(rise, fall);
      out.cancel = io.at(at, () => { put(key, wired, out, rise < fall ? high : low, null, at); arm(); });
    };
    arm();
  };
  const sync = () => {
    if (syncing) return;
    syncing = true;
    try {
      for (let i = 0; i < entries.length; i++) {
        const { key, def, wired, out } = entries[i];
        if (def.kind === 'pwm') { pwm(key, wired, out, def); continue; }
        if (def.kind === 'analog') {
          const volts = powered ? val(def.volts) : 0;
          if (out.signature === volts) continue;
          out.signature = volts;
          if (wired) io.analog(key, volts);
          io.mark();
        } else put(key, wired, out, powered ? val(def.drive) : null, powered ? val(def.pull) : null);
      }
    } finally { syncing = false; }
  };
  for (let i = 0; i < entries.length; i++) {
    const { key, def, wired } = entries[i];
    if (def.kind !== 'analog' && wired) {
      io.onPin(key, () => {
        if (!powered || syncing) return;
        effects(def.onChange);
        sync(); io.mark();
      });
    }
  }
  return { read, sync, power(on) { powered = on; sync(); } };
}
