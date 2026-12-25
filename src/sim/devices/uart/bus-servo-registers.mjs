/**
 * [INPUT]: ./bus-servo-tables 的寄存器行。
 * [OUTPUT]: 对外提供 createRegisters(rows, bigEndian) → {get, set, known, rowAt, read(address, length, value) → 字节, decode(address, data) → [{row, value, whole}], names}。
 * [POS]: sim/devices/uart/bus-servo 的寄存器表：地址与字节序、按名字取值；取值范围与错误码由 ./bus-servo.mjs 按协议判断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function createRegisters(rows, bigEndian = false) {
  const table = rows.map(([address, size, name, access, initial, min, max, signed]) => ({ address, size, name, access, initial, min, max, signed: signed === 'signed' }));
  const byAddress = new Map(table.flatMap((row) => Array.from({ length: row.size }, (_, i) => [row.address + i, row])));
  const values = new Map(table.map((row) => [row.name, row.initial]));
  const shift = (row, offset) => 8 * (bigEndian ? row.size - 1 - offset : offset);
  const byteOf = (row, value, address) => (value >> shift(row, address - row.address)) & 0xff;

  return {
    rows: table, rowAt: (address) => byAddress.get(address),
    get: (name) => values.get(name) ?? 0, known: (name) => values.get(name) !== null, set: (name, value) => values.set(name, value),
    /* value(row)：此刻的值；没有登记的地址由 missing(address) 处理，读出 0 */
    read(address, length, value, missing) {
      const seen = new Map();
      return Array.from({ length }, (_, i) => {
        const row = byAddress.get(address + i);
        if (!row) { missing(address + i); return 0; }
        if (!seen.has(row)) seen.set(row, value(row));
        return byteOf(row, seen.get(row), address + i);
      });
    },
    /* 把写入的字节拼成寄存器值；只写了一部分的寄存器用现值补齐，whole 为 false */
    decode(address, data) {
      const items = new Map();
      data.forEach((byte, i) => {
        const row = byAddress.get(address + i);
        const key = row ?? address + i;
        const item = items.get(key) ?? { row, address: address + i, value: row ? values.get(row.name) ?? 0 : byte, count: 0 };
        if (row) { const bits = shift(row, address + i - row.address); item.value = (item.value & ~(0xff << bits)) | (byte << bits); }
        item.count++;
        items.set(key, item);
      });
      return [...items.values()].map(({ row, address: at, value, count }) => ({ row, address: at, value: row && !row.signed ? value >>> 0 : value, whole: row !== undefined && count === row.size }));
    },
  };
}
