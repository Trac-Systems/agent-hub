import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

export async function readSecret(input = process.stdin, output = process.stderr) {
  if (!input.isTTY) {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > 64 * 1024) throw new Error('The secret is too long.');
      chunks.push(data);
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }

  output.write('Secret value: ');
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input, output: muted, terminal: true, historySize: 0 });
  try {
    return await new Promise((resolve, reject) => {
      reader.once('line', resolve);
      reader.once('SIGINT', () => reject(new Error('Secret entry cancelled.')));
      reader.once('close', () => reject(new Error('Secret entry cancelled.')));
    });
  } finally {
    reader.close();
    output.write('\n');
  }
}
