import { StringDecoder } from 'node:string_decoder';

const MARKER = '[redacted]';

export function createRedactor() {
  const values = new Set();
  let pattern;
  let tail = 0;

  function add(secrets) {
    const count = values.size;
    for (const value of Object.values(secrets)) {
      if (!value) continue;
      values.add(value);
      values.add(JSON.stringify(value).slice(1, -1));
    }
    if (values.size === count) return;
    const ordered = [...values].sort((a, b) => b.length - a.length);
    tail = ordered[0].length - 1;
    pattern = new RegExp(ordered.map(value => value.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  }

  function text(value) {
    return pattern ? value.replace(pattern, MARKER) : value;
  }

  function json(value) {
    if (!pattern) return value;
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(json);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), json(item)]));
    }
    return value;
  }

  function stream(write) {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    return {
      push(chunk) {
        buffer += decoder.write(chunk);
        let end = Math.max(0, buffer.length - tail);
        if (pattern && end > 0) {
          for (const match of buffer.matchAll(pattern)) {
            if (match.index >= end) break;
            end = Math.max(end, match.index + match[0].length);
          }
        }
        if (end > 0) write(text(buffer.slice(0, end)));
        buffer = buffer.slice(end);
      },
      flush() {
        buffer += decoder.end();
        if (buffer) write(text(buffer));
        buffer = '';
      },
    };
  }

  return { add, text, json, stream };
}
