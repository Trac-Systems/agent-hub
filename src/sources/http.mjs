export function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('An HTTPS URL is required.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('An HTTPS URL without credentials is required.');
  return url;
}

export async function request(fetch, value, { timeoutMs = 30_000, initialHeaders, ...options } = {}) {
  let url = httpsUrl(value);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let i = 0; i < 6; i++) {
    const response = await fetch(url.href, { ...options, signal, redirect: 'manual',
      ...(i === 0 && initialHeaders && { headers: { ...options.headers, ...initialHeaders } }),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const destination = response.headers.get('location');
    if (!destination) throw new Error('The download redirect has no destination.');
    url = httpsUrl(new URL(destination, url));
  }
  throw new Error('The download redirected too many times.');
}

export async function* boundedResponseChunks(response, maxBytes) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The server returned HTTP ' + response.status + '.');
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('The download exceeds the size limit.');
  }
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('The download exceeds the size limit.');
    yield chunk;
  }
}

export async function responseBytes(response, maxBytes) {
  const chunks = [];
  for await (const chunk of boundedResponseChunks(response, maxBytes)) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export const METADATA_LIMIT = 8 * 1024 * 1024;
export const ARCHIVE_LIMIT = 200 * 1024 * 1024;
export const ARCHIVE_TIMEOUT = 120_000;
export async function download(fetch, value, { maxBytes = ARCHIVE_LIMIT, timeoutMs = ARCHIVE_TIMEOUT, ...options } = {}) {
  return responseBytes(await request(fetch, value, { timeoutMs, ...options }), maxBytes);
}

export async function jsonResponse(response, maxBytes = METADATA_LIMIT) {
  return JSON.parse((await responseBytes(response, maxBytes)).toString('utf8'));
}
