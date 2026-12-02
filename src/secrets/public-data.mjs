const credential = /(?:password|passwd|passphrase|privatekey|secretkey|apikey|accesstoken|refreshtoken|authtoken|sessiontoken|ownertoken|dashboardtoken|authorization|mnemonic|credential|bearer|cookie|walletseed|signinticket|dashboardurl)/;
const exact = new Set(['token', 'tokens', 'secret', 'secrets', 'seed', 'ticket', 'login', 'environment', 'env']);

export function hidePrivateLinks(text) {
  return text.replace(/([?&](?:t|token|access_token|api_key|ticket|password)=)[^&#\s"'<>]+/gi, '$1[redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>/?#]+@/gi, '$1[redacted]@');
}

export function hideCredentials(value) {
  if (typeof value === 'string') return hidePrivateLinks(value);
  if (Array.isArray(value)) return value.map(hideCredentials);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => {
    const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    return !exact.has(name) && !credential.test(name);
  }).map(([key, item]) => [key, hideCredentials(item)]));
}
