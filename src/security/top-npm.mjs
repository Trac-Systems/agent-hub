// A fixed baseline of widely used npm packages. Keep it stable so offline scans are reproducible.
export const TOP_NPM = new Set(`
@babel/core @babel/parser @babel/runtime @babel/traverse @babel/types @babel/preset-env @babel/helper-plugin-utils
@eslint/js @jridgewell/trace-mapping @jridgewell/sourcemap-codec @types/node @types/react @types/react-dom
@types/express @types/lodash @types/jest @typescript-eslint/parser @typescript-eslint/eslint-plugin
@aws-sdk/client-s3 @aws-sdk/client-dynamodb @vitejs/plugin-react @sentry/node @tanstack/react-query
abab accepts acorn acorn-jsx agent-base ajv ajv-formats ansi-escapes ansi-regex ansi-styles anymatch argparse
array-flatten asn1 assertion-error async async-retry asynckit axios balanced-match base64-js bcrypt bcryptjs
binary-extensions body-parser brace-expansion braces browserslist buffer buffer-from bufferutil bytes cac cacheable-request
call-bind camelcase caniuse-lite chalk chokidar ci-info clean-stack cli-cursor cli-spinners cliui clone clsx color
color-convert color-name colorette commander common-tags concat-map concat-stream content-disposition content-type cookie
cookie-parser cookie-signature core-js cosmiconfig cors cross-fetch cross-spawn crypto-js css-loader css-tree cssesc
debug decamelize deep-equal deepmerge define-data-property define-properties delayed-stream depd destroy detect-indent
detect-libc diff dotenv dotenv-expand duplexer ee-first electron emoji-regex encodeurl end-of-stream entities
env-paths error-ex es-module-lexer esbuild escalade escape-html escape-string-regexp eslint eslint-config-prettier
eslint-plugin-import eslint-plugin-react eslint-scope esprima estraverse esutils etag eventemitter3 events execa exit
express extend fast-deep-equal fast-glob fast-json-stable-stringify fastq fdir file-entry-cache fill-range finalhandler
find-up flat-cache follow-redirects form-data forwarded fresh fs-extra fsevents function-bind gensync get-caller-file
get-intrinsic get-stream get-tsconfig glob glob-parent globals globby graceful-fs graphql gzip-size has-flag has-symbols
hasown he hosted-git-info html-escaper http-errors http-proxy http-proxy-agent https-proxy-agent iconv-lite ignore
import-fresh imurmurhash inflight inherits ipaddr.js is-arrayish is-binary-path is-core-module is-extglob is-fullwidth-code-point
is-glob is-number is-plain-obj is-stream is-unicode-supported isarray isexe istanbul-lib-coverage istanbul-lib-instrument
jackspeak jest jest-cli jest-worker joi js-tokens js-yaml jsdom json-buffer json-parse-even-better-errors json-schema
json-schema-traverse json5 jsonfile jsonwebtoken jszip kleur leven lilconfig lines-and-columns lodash lodash-es
lru-cache make-dir merge-stream merge2 methods micromatch mime mime-db mime-types mimic-fn minimalistic-assert
minimatch minimist minipass mkdirp moment mongodb mongoose morgan ms nanoid negotiator next node-fetch node-gyp nodemon
normalize-path npm npm-run-path object-assign object-inspect once on-finished on-headers onetime open ora p-limit p-locate
p-map p-try package-json parse-json parseurl path-exists path-is-absolute path-key path-parse path-scurry path-to-regexp
picocolors picomatch pify pirates pkg-dir postcss postcss-selector-parser prettier pretty-format process-nextick-args
proxy-addr proxy-from-env punycode qs queue-microtask randombytes range-parser raw-body react react-dom react-is
react-router react-router-dom read-pkg readable-stream readdirp regexpp regenerator-runtime require-directory resolve
resolve-from reusify rimraf rollup run-parallel safe-buffer safer-buffer sass scheduler semver send serve-static
setprototypeof shebang-command shebang-regex shell-quote side-channel signal-exit slash source-map source-map-js
source-map-support sprintf-js stack-utils statuses string-width string_decoder strip-ansi strip-bom strip-json-comments
supports-color tar terser through through2 tiny-glob to-regex-range toidentifier tr46 ts-node tslib tsx type-fest
type-is typescript undici undici-types universalify unpipe update-browserslist-db uri-js url-parse util-deprecate uuid
vary vite vitest walker webpack webidl-conversions whatwg-url which word-wrap wrap-ansi wrappy ws y18n yallist yaml
yargs yargs-parser yocto-queue zod
`.trim().split(/\s+/));

function distanceOne(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const differences = [...a].reduce((indices, letter, i) => letter === b[i] ? indices : [...indices, i], []);
    if (differences.length === 1) return true;
    const [i, j] = differences;
    return differences.length === 2 && j === i + 1 && a[i] === b[j] && a[j] === b[i];
  }
  if (a.length < b.length) [a, b] = [b, a];
  let i = 0;
  while (i < b.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i);
}

export function similarPackage(name) {
  if (typeof name !== 'string' || TOP_NPM.has(name)) return undefined;
  return [...TOP_NPM].find(other => distanceOne(name, other));
}
