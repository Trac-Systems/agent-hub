export function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('An HTTPS URL is required.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('An HTTPS URL without credentials is required.');
  return url;
}

export async function request(fetch, value, { timeoutMs = 30_000, ...options } = {}) {
  let url = httpsUrl(value);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let i = 0; i < 6; i++) {
    const response = await fetch(url.href, { ...options, signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const destination = response.headers.get('location');
    if (!destination) throw new Error('The download redirect has no destination.');
    url = httpsUrl(new URL(destination, url));
  }
  throw new Error('The download redirected too many times.');
}

export async function responseBytes(response, maxBytes) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The server returned HTTP ' + response.status + '.');
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('The download exceeds the size limit.');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('The download exceeds the size limit.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

export const METADATA_LIMIT = 8 * 1024 * 1024;
export async function download(fetch, value, { maxBytes = 200 * 1024 * 1024, timeoutMs = 120_000, ...options } = {}) {
  return responseBytes(await request(fetch, value, { timeoutMs, ...options }), maxBytes);
}

export async function jsonResponse(response, maxBytes = METADATA_LIMIT) {
  return JSON.parse((await responseBytes(response, maxBytes)).toString('utf8'));
}
