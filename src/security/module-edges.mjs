const TOKEN = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*|./ysu;
const QUOTED = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
const REGEXP = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/iy;
const TEMPLATE = /(?:\\[\s\S]|[^$`\\]|\$(?!\{))*(?:\$\{|`|$)/y;
const BEFORE_EXPRESSION = new Set(['=', '(', '[', '{', ',', ':', ';', '!', '?', '&', '|', '+', '-', '*',
  '%', '~', 'return', 'case', 'throw', 'yield', 'await', 'typeof', 'void', 'delete', 'of', 'in']);

function decodeLiteral(value) {
  const escaped = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return value.replace(/\\(?:\r\n|\r|\n|u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([\s\S]))/gi,
    (_, codePoint, unicode, hex, char) => {
      if (codePoint || unicode || hex) {
        const number = parseInt(codePoint ?? unicode ?? hex, 16);
        return number <= 0x10ffff ? String.fromCodePoint(number) : '\0';
      }
      return char === undefined ? '' : escaped[char] ?? char;
    });
}

function tokenize(text) {
  const tokens = [];
  const templates = [];
  let start = text.startsWith('#!') ? (text.indexOf('\n') + 1 || text.length) : 0;
  let line = start ? 2 : 1;
  const consume = value => {
    start += value.length;
    for (const match of value.matchAll(/\r\n|\r|\n/g)) line++;
  };
  function template(first) {
    const atLine = line;
    if (first) consume('`');
    TEMPLATE.lastIndex = start;
    const part = TEMPLATE.exec(text)[0];
    consume(part);
    if (part.endsWith('${')) {
      templates.push(0);
      tokens.push({ value: '<template expression>', line: atLine });
    } else {
      tokens.push({ value: first ? decodeLiteral(part.slice(0, -1)) : '<end template>', literal: first, line: atLine });
    }
  }
  while (start < text.length) {
    TOKEN.lastIndex = start;
    const value = TOKEN.exec(text)[0];
    if (/^\s|^\/\//.test(value) || value.startsWith('/*')) {
      consume(value);
      continue;
    }
    if (value === '`') {
      template(true);
      continue;
    }
    if (templates.length && value === '}' && templates.at(-1) === 0) {
      templates.pop();
      consume(value);
      template(false);
      continue;
    }
    if (templates.length && (value === '{' || value === '}')) templates[templates.length - 1] += value === '{' ? 1 : -1;
    if (value === '"' || value === "'") {
      QUOTED.lastIndex = start;
      const matched = QUOTED.exec(text)?.[0];
      if (matched) {
        tokens.push({ value: decodeLiteral(matched.slice(1, -1)), literal: true, line });
        consume(matched);
        continue;
      }
    }
    if (value === '/' && (!tokens.length || BEFORE_EXPRESSION.has(tokens.at(-1).value))) {
      REGEXP.lastIndex = start;
      const matched = REGEXP.exec(text)?.[0];
      if (matched) {
        tokens.push({ value: '<regular expression>', line });
        consume(matched);
        continue;
      }
    }
    tokens.push({ value, line });
    consume(value);
  }
  return tokens;
}

export function moduleEdges(text) {
  const tokens = tokenize(text);
  const edges = [];
  const dynamic = [];
  const loaders = new Set(['require']);
  for (let index = 2; index < tokens.length - 1; index++) {
    if (tokens[index].value === 'createRequire' && !tokens[index].literal && tokens[index - 1].value === '=' &&
        tokens[index + 1].value === '(') loaders.add(tokens[index - 2].value);
  }
  for (let index = 0; index < tokens.length; index++) {
    const { value, literal, line } = tokens[index];
    if (literal) continue;
    const token = offset => tokens[index + offset];
    const at = (offset, want) => token(offset)?.value === want && !token(offset)?.literal;
    const argument = offset => {
      const specifier = token(offset);
      if (specifier?.literal && (at(offset + 1, ')') || at(offset + 1, ','))) return specifier.value;
    };
    function method(open) {
      if (!(at(-1, '{') || at(-1, '}') || at(-1, ',') || at(-1, 'async'))) return false;
      let depth = 0;
      for (let offset = open; index + offset < tokens.length; offset++) {
        if (at(offset, '(')) depth++;
        if (at(offset, ')') && --depth === 0) return at(offset + 1, '{');
      }
      return false;
    }
    const requireCall = loaders.has(value) && (!at(-1, '.') || value === 'require' && at(-2, 'module'));
    if (value === 'import' && !at(-1, '.') || requireCall) {
      const open = at(1, '(') ? 1 : requireCall && at(1, '.') && at(2, 'resolve') && at(3, '(') ? 3 : 0;
      if (open) {
        const specifier = argument(open + 1);
        if (specifier !== undefined) edges.push({ specifier });
        else if (!method(open)) dynamic.push({ line, kind: requireCall ? 'require' : 'import' });
      } else if (value === 'import' && token(1)?.literal) {
        edges.push({ specifier: token(1).value });
      }
    }
    if (value === 'from' && token(1)?.literal && (at(-1, '}') || at(-1, '*') || /^[\p{ID_Start}$_]/u.test(token(-1)?.value ?? ''))) {
      edges.push({ specifier: token(1).value });
    }
    if (value === 'URL' && at(-1, 'new') && at(1, '(') && token(2)?.literal && at(3, ',') &&
        at(4, 'import') && at(5, '.') && at(6, 'meta') && at(7, '.') && at(8, 'url')) {
      edges.push({ specifier: token(2).value, base: 'file' });
    }
    if ((value === 'join' || value === 'resolve') && at(1, '(') && at(3, ',') && token(4)?.literal &&
        (at(2, 'root') || at(2, '__dirname'))) {
      edges.push({ specifier: token(4).value, base: at(2, 'root') ? 'release' : 'file' });
    }
    if ((value === 'fork' || value === 'Worker') && at(1, '(') && argument(2)) {
      edges.push({ specifier: argument(2), base: 'release' });
    }
  }
  return { edges, dynamic };
}
