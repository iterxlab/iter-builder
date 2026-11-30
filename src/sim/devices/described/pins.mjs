/**
 * [INPUT]: Compiled pin expressions, device IO, expression/effect callbacks.
 * [OUTPUT]: Descriptor pin driver: digital strong/weak levels, phased PWM and ADC voltage.
 * [POS]: No chip names or register addresses; all electrical choices are descriptor data.
 * [PROTOCOL]: Update described/AGENTS.md when changing this contract.
 */
export function descriptorPins(defs, io, val, effects) {
  const outputs = new Map(Object.keys(defs).map((key) => [key, { level: null, pull: null, signature: null, cancel: null }]));
  let powered = false; let syncing = false;
  const put = (key, level, pull = null, us) => {
    const out = outputs.get(key);
    const changed = out.level !== level || out.pull !== pull;
    const levelChanged = out.level !== level;
    const pullChanged = out.pull !== pull;
    out.level = level; out.pull = pull;
    if (io.has(key)) { if (pullChanged) io.wirePull(key, pull); if (levelChanged) io.drive(key, level, us); }
    if (changed) io.mark();
  };
  const read = (key) => defs[key].kind === 'analog' ? outputs.get(key).signature
    : io.has(key) ? io.level(key) : (outputs.get(key).level ?? outputs.get(key).pull);
  const pwm = (key, def) => {
    const out = outputs.get(key);
    const run = powered && Boolean(val(def.run));
    const idle = powered ? val(def.idle) : null;
    const period = val(def.periodUs); const origin = val(def.originUs);
    const on = val(def.on) * period; const off = val(def.off) * period;
    const high = val(def.high); const low = val(def.low);
    const signature = JSON.stringify([run, idle, period, origin, on, off, high, low]);
    if (signature === out.signature) return;
    out.signature = signature; out.cancel?.(); out.cancel = null;
    if (!run) { put(key, idle); return; }
    if (!(Number.isFinite(period) && period > 0 && on >= 0 && on < period && off >= 0 && off < period)) throw new Error(`invalid descriptor PWM at ${key}`);
    const phase = ((io.nowUs() - origin) % period + period) % period;
    const active = on < off ? phase >= on && phase < off : on > off && (phase >= on || phase < off);
    put(key, active ? high : low);
    if (on === off) return;
    const arm = () => {
      const now = io.nowUs();
      const next = (offset) => {
        let at = origin + (Math.floor((now - origin - offset) / period) + 1) * period + offset;
        if (at <= now) at += period;
        return at;
      };
      const rise = next(on); const fall = next(off); const at = Math.min(rise, fall);
      out.cancel = io.at(at, () => { put(key, rise < fall ? high : low, null, at); arm(); });
    };
    arm();
  };
  const sync = () => {
    if (syncing) return;
    syncing = true;
    try {
      for (const [key, def] of Object.entries(defs)) {
        if (def.kind === 'pwm') { pwm(key, def); continue; }
        if (def.kind === 'analog') {
          const volts = powered ? val(def.volts) : 0;
          const out = outputs.get(key);
          if (out.signature === volts) continue;
          out.signature = volts;
          if (io.has(key)) io.analog(key, volts);
          io.mark();
        } else put(key, powered ? val(def.drive) : null, powered ? val(def.pull) : null);
      }
    } finally { syncing = false; }
  };
  for (const [key, def] of Object.entries(defs)) if (def.kind !== 'analog' && io.has(key)) {
    io.onPin(key, () => {
      if (!powered || syncing) return;
      effects(def.onChange);
      sync(); io.mark();
    });
  }
  return { read, sync, power(on) { powered = on; sync(); } };
}
