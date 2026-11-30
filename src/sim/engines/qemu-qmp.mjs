/**
 * [INPUT]: QEMU Machine Protocol over a per-process loopback socket.
 * [OUTPUT]: listenQmp() → a reserved endpoint and a peer for QMP commands.
 * [POS]: QEMU host lifecycle, separate from the guest UART. Protocol:
 *        https://www.qemu.org/docs/master/interop/qmp-spec.html
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';

export async function listenQmp() {
  let socket; let connect;
  const peer = new Promise((resolve) => { connect = resolve; });
  const server = createServer((incoming) => {
    if (socket) { incoming.destroy(); return; }
    socket = incoming;
    server.close();
    connect(qmpPeer(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    // QEMU connects to the already bound host endpoint. No free-port probe
    // or Unix-socket dependency on Windows; neither UART nor QMP is public.
    args: ['-serial', 'stdio', '-monitor', 'none', '-qmp', 'tcp:127.0.0.1:' + port + ',server=off,nodelay=on', '-S'],
    peer,
    close() { if (server.listening) server.close(); socket?.destroy(); },
  };
}

function qmpPeer(socket) {
  socket.setNoDelay(true);
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const pending = new Map();
  let error; let nextId = 0;
  const wait = (id, eofOK = false) => new Promise((resolve, reject) => {
    if (error) reject(error); else pending.set(id, { resolve, reject, eofOK });
  });
  const greeting = wait('greeting');
  function end(cause, eof = false) {
    error ??= cause;
    for (const req of pending.values()) {
      if (eof && req.eofOK) req.resolve(); else req.reject(error);
    }
    pending.clear();
  }
  socket.on('error', (e) => end(e));
  lines.on('error', (e) => end(e));
  socket.on('close', () => end(new Error('QMP disconnected'), true));
  lines.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      const id = msg.QMP ? 'greeting' : msg.id;
      const req = pending.get(id);
      if (!req) return; // asynchronous event, or no request with this id
      pending.delete(id);
      if (msg.error) req.reject(new Error('QMP: ' + msg.error.desc));
      else if (msg.QMP || Object.hasOwn(msg, 'return')) req.resolve(msg.return);
      else req.reject(new Error('QMP reply has no result'));
    } catch (e) { end(e); socket.destroy(); }
  });
  return {
    greeting,
    command(execute, eofOK = false) {
      const id = ++nextId;
      const reply = wait(id, eofOK);
      if (!error) socket.write(JSON.stringify({ execute, id }) + '\n');
      return reply;
    },
  };
}