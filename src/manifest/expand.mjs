// Placeholder expansion and `expect` evaluation for agenthub.json (docs/manifest-spec.md).
const PLACEHOLDER = /\{(app|data|config|node|home|binary|python|keyFile)\}/g;

export function expandString(value, vars) {
  if (typeof value !== 'string') throw new TypeError('Expected a string');
  const out = value.replace(PLACEHOLDER, (_, name) => {
    if (typeof vars[name] !== 'string' || vars[name] === '') throw new Error(`Placeholder {${name}} has no value`);
    return vars[name];
  });
  if (/\{[a-z]+\}/.test(out)) throw new Error(`Unknown placeholder in "${value}"`);
  return out;
}

export const expandArgv = (argv, vars) => argv.map(a => expandString(a, vars));

export function expandEnv(env = {}, vars) {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expandString(v, vars)]));
}

/** Resolves the manifest's paths into the variables used by every command. */
export function resolveVars(manifest, { app, node, home, data, binary, python }) {
  const base = { app, node, home };
  const dataDir = data ?? expandString(manifest.paths?.data ?? '{home}/.agent-hub/data/' + manifest.id, base);
  const vars = { ...base, data: dataDir };
  if (binary) vars.binary = binary;
  if (python) vars.python = python;
  if (manifest.paths?.config) vars.config = expandString(manifest.paths.config, vars);
  return vars;
}

export function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (part === 'length' && (Array.isArray(cur) || typeof cur === 'string')) { cur = cur.length; continue; }
    if (!Object.hasOwn(Object(cur), part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

const EXPECT = /^(!)?([A-Za-z_][\w]*(?:\.[\w]+)*)(?:\s*(==|!=)\s*(.+))?$/;

export function checkExpectSyntax(expr) { return typeof expr === 'string' && EXPECT.test(expr.trim()) && (() => {
  const m = expr.trim().match(EXPECT); if (!m[3]) return true; if (m[1]) return false;
  try { JSON.parse(m[4]); return true; } catch { return false; } })(); }

/** Evaluates an `expect` expression against parsed JSON. */
export function evaluateExpect(expr, json) {
  if (expr === null || expr === undefined) return true;
  const m = String(expr).trim().match(EXPECT);
  if (!m) throw new Error(`Bad expect expression: ${expr}`);
  const [, not, path, op, literal] = m;
  const value = getPath(json, path);
  if (!op) return not ? !value : Boolean(value);
  if (not) throw new Error(`Bad expect expression: ${expr}`);
  const want = JSON.parse(literal);
  const equal = JSON.stringify(value) === JSON.stringify(want);
  return op === '==' ? equal : !equal;
}
