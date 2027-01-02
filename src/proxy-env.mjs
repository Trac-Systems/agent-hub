const PROXY = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
const NPM = ['NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'NPM_CONFIG_NOPROXY', 'NPM_CONFIG_CAFILE'];
const NETWORK = [...PROXY, ...NPM, ...[...PROXY, ...NPM].map(key => key.toLowerCase()),
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];

const RESERVED = new Set([
  ...NETWORK, 'NODE_USE_ENV_PROXY', 'SSL_CERT_DIR', 'NODE_OPTIONS', 'NODE_PATH',
  'PATH', 'HOME', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
]);

export function reservedSecretEnv(name) {
  // Windows treats environment keys case-insensitively.
  const key = name.toUpperCase();
  return RESERVED.has(key) || key.startsWith('DYLD_');
}

export function proxyEnvironment(source = process.env) {
  return Object.fromEntries(NETWORK.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}

export function appProxyEnvironment(source = process.env) {
  const env = proxyEnvironment(source);
  if (source.NODE_USE_ENV_PROXY !== undefined) env.NODE_USE_ENV_PROXY = source.NODE_USE_ENV_PROXY;
  return env;
}

export function proxyCredentials(env) {
  const credentials = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^(?:https?_proxy|all_proxy|npm_config_(?:https_)?proxy)$/i.test(key) || !value) continue;
    try {
      const { username, password } = new URL(value.includes('://') ? value : 'http://' + value);
      if (!username && !password) continue;
      credentials.push(username, password);
      const decoded = [username, password].map(field => decodeURIComponent(field));
      credentials.push(...decoded, Buffer.from(decoded.join(':')).toString('base64'));
    } catch {
      credentials.push(value);
    }
  }
  return credentials;
}
