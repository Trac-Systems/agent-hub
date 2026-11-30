import { MAX_BACKUP_BYTES } from '../keys/backup.mjs';
import { KeysError } from '../keys/error.mjs';
import { body, httpError, json } from './server.mjs';

export function createKeysApi(keys, requests, mutate, changed) {
  return async (req, res, path) => {
    if (!keys) throw httpError(503, 'Keys are unavailable in this build.');
    try {
      if (req.method === 'GET' && path === '/api/keys') return { ...await keys.list(), requests: requests.list() };
      const request = /^\/api\/keys\/requests\/([a-f0-9-]+)$/.exec(path);
      if (req.method === 'DELETE' && request) {
        requests.remove(request[1]);
        return { ok: true };
      }
      if (req.method !== 'POST') throw httpError(404, 'Page not found.');
      if (path === '/api/keys/backup') {
        const { appId, keyId, passphrase, requestId } = await body(req);
        const request = requests.require(requestId, 'backup');
        const { filename, bytes } = await mutate(() => keys.backup({
          selection: request?.selection ?? { appId, keyId }, passphrase,
        }));
        requests.remove(requestId);
        changed();
        if (!res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
            'Content-Disposition': 'attachment; filename="' + filename + '"' });
          res.end(bytes);
        }
        return;
      }
      if (path === '/api/keys/restore/preview') {
        const { backup, passphrase, requestId } = await body(req, MAX_BACKUP_BYTES + 8192);
        if (typeof backup !== 'string') throw httpError(400, 'Upload an AgentHub keys backup.');
        if (Buffer.byteLength(backup) > MAX_BACKUP_BYTES) throw httpError(413, 'The backup exceeds 10 MiB.');
        requests.require(requestId, 'restore');
        return mutate(() => keys.previewRestore({ bytes: Buffer.from(backup), passphrase, requestId }));
      }
      if (path === '/api/keys/restore/confirm') {
        const { previewId, confirm } = await body(req);
        const { requestId, ...result } = await mutate(() => keys.confirmRestore({ previewId, confirm })).finally(changed);
        requests.remove(requestId);
        return result;
      }
      if (path === '/api/keys/share') {
        const { fromApp, fromKey, toApp, toKey, confirm } = await body(req);
        if (confirm !== true) throw new KeysError('Confirm identity sharing first.');
        return mutate(() => keys.share(fromApp, fromKey, toApp, toKey)).finally(changed);
      }
      if (path === '/api/keys/reveal') {
        const { appId, keyId, confirm } = await body(req);
        const result = await mutate(() => keys.reveal({ appId, keyId, confirm }));
        if (!res.destroyed) json(res, result);
        return;
      }
      throw httpError(404, 'Page not found.');
    } catch (error) {
      if (error.status) throw error;
      // Unexpected errors can include filesystem paths or excerpts from a parser.
      if (error instanceof KeysError) throw httpError(409, error.message, error.archives && { archives: error.archives });
      throw httpError(409, 'AgentHub could not complete the Keys operation.');
    }
  };
}
