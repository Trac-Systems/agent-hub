const PROXY = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
const NPM = ['NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'NPM_CONFIG_NOPROXY', 'NPM_CONFIG_CAFILE'];
const NETWORK = [...PROXY, ...NPM, ...[...PROXY, ...NPM].map(key => key.toLowerCase()),
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];

export function proxyEnvironment() {
  return Object.fromEntries(NETWORK.filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
}
