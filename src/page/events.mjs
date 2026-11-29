export function createPageEvents({ log, redact, interval = 2500 }) {
  const streams = new Set();
  let read, pending, dirty = false, pulse = false, snapshot;
  const heartbeat = setInterval(() => {
    for (const res of streams) send(res, ': heartbeat\n\n');
  }, 15_000).unref();
  const polling = setInterval(() => {
    if (streams.size && !pending) changed(true);
  }, interval).unref();

  function send(res, chunk) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 512 * 1024) res.destroy();
    else res.write(chunk);
  }

  function broadcast(type, value) {
    if (!streams.size) return;
    const message = `event: ${type}\ndata: ${JSON.stringify(redact(value))}\n\n`;
    for (const res of streams) send(res, message);
  }

  function changed(refresh = false) {
    dirty = true;
    pulse ||= refresh;
    if (streams.size && read && !pending) {
      pending = (async () => {
        do {
          dirty = false;
          const force = pulse;
          pulse = false;
          const state = await read();
          if (!streams.size) return;
          const serialized = JSON.stringify(redact(state));
          if (force || serialized !== snapshot) {
            snapshot = serialized;
            for (const res of streams) send(res, `event: state\ndata: ${snapshot}\n\n`);
          }
        } while (dirty && streams.size);
      })().catch(() => log('Could not refresh the local page.')).finally(() => { pending = undefined; });
    }
  }

  return {
    setStateReader(fn) { read = fn; },
    changed,
    emit(type, value) { broadcast(type, value); changed(); },
    connect(res) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      send(res, ': connected\n\n');
      if (snapshot) send(res, `event: state\ndata: ${snapshot}\n\n`);
      streams.add(res);
      res.once('close', () => {
        streams.delete(res);
        if (!streams.size) snapshot = undefined;
      });
      changed();
    },
    close() {
      clearInterval(polling);
      clearInterval(heartbeat);
      for (const res of streams) res.end();
      streams.clear();
    },
  };
}
