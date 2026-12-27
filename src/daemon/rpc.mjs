import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

const MAX_FRAME = 32 * 1024 * 1024;

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class RpcDisconnected extends RpcError {
  constructor() {
    super(-32000, 'Connection to AgentHub closed.');
  }
}

export class RpcPeer extends EventEmitter {
  #next = 0;
  #outgoing = new Map();
  #incoming = new Map();
  #buffer = '';
  #decoder = new StringDecoder('utf8');

  constructor(socket, { handle, redact = value => value } = {}) {
    super();
    Object.assign(this, { socket, handle, redact });
    socket.on('data', chunk => this.#receive(chunk));
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      const error = new RpcDisconnected();
      for (const { reject } of this.#outgoing.values()) reject(error);
      for (const controller of this.#incoming.values()) controller.abort(error);
      this.#outgoing.clear();
      this.#incoming.clear();
      this.emit('close');
    });
  }

  #send(frame) {
    if (this.socket.destroyed || this.socket.writableEnded) {
      throw new RpcDisconnected();
    }
    const data = JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';
    if (Buffer.byteLength(data) > MAX_FRAME) throw new RpcError(-32000, 'AgentHub message is too large.');
    this.socket.write(data);
  }

  request(method, params, { signal, onprogress, context } = {}) {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => {
        this.#outgoing.delete(id);
        const reason = signal.reason?.message ?? signal.reason;
        this.notify('notifications/cancelled', {
          requestId: id, ...(typeof reason === 'string' && { reason }),
        });
        reject(signal.reason);
      };
      const settled = callback => value => {
        signal?.removeEventListener('abort', abort);
        callback(value);
      };
      this.#outgoing.set(id, { resolve: settled(resolve), reject: settled(reject), onprogress, context });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.#send({ id, method, params }); }
      catch (error) {
        this.#outgoing.delete(id);
        settled(reject)(error);
      }
    });
  }

  notify(method, params) {
    try { this.#send({ method, params }); } catch {}
  }

  #receive(chunk) {
    this.#buffer += this.#decoder.write(chunk);
    let newline;
    while ((newline = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_FRAME) return this.close();
      let frame;
      try { frame = JSON.parse(line); } catch { return this.close(); }
      if (!frame || frame.jsonrpc !== '2.0') return this.close();
      if (typeof frame.method === 'string') {
        if (Object.hasOwn(frame, 'id')) void this.#request(frame);
        else if (frame.method === 'notifications/cancelled') {
          const reason = frame.params?.reason;
          this.#incoming.get(frame.params?.requestId)?.abort(
            typeof reason === 'string' ? reason : 'The caller cancelled the request.',
          );
        } else if (frame.method === 'notifications/progress') {
          this.#outgoing.get(frame.params?.requestId)?.onprogress?.(frame.params.value);
        } else {
          this.emit('notification', frame.method, frame.params);
        }
      } else {
        const handler = this.#outgoing.get(frame.id);
        if (!handler) continue;
        this.#outgoing.delete(frame.id);
        if (frame.error) handler.reject(new RpcError(frame.error.code, frame.error.message, frame.error.data));
        else handler.resolve(frame.result);
      }
    }
    if (Buffer.byteLength(this.#buffer) > MAX_FRAME) this.close();
  }

  async #request(frame) {
    const { id, method, params = {} } = frame;
    if (this.#incoming.has(id)) return this.close();
    const controller = new AbortController();
    this.#incoming.set(id, controller);
    try {
      if (!this.handle) throw new RpcError(-32601, 'Method not found.');
      const parent = this.#outgoing.get(params?.requestId)?.context;
      const result = await this.handle(method, params, { id, signal: controller.signal, parent });
      if (!controller.signal.aborted) this.#send({ id, result: result ?? null });
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = Number.isSafeInteger(error?.code) ? error.code : -32603;
      const message = error?.message ?? 'AgentHub could not handle the request.';
      try {
        this.#send({ id, error: { code, message: this.redact(message), data: this.redact(error?.data) } });
      } catch {
        try {
          this.#send({ id, error: { code: -32000, message: 'AgentHub message is too large.' } });
        } catch {}
      }
    } finally {
      this.#incoming.delete(id);
    }
  }

  close() {
    this.socket.destroy();
  }
}
