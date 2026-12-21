// wrangler.jsonc uses comments and trailing commas; JSON.parse does not accept them.
export function parseJsonc(text) {
  if (typeof text !== 'string') throw new TypeError('JSONC input must be a string');
  return JSON.parse(removeTrailingCommas(stripComments(text)));
}

function stripComments(text) {
  let out = '';
  let quote = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (quote) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      quote = true;
      out += char;
      i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

function removeTrailingCommas(text) {
  let out = '';
  let quote = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (quote) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      quote = true;
      out += char;
      i += 1;
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next += 1;
      if (text[next] === '}' || text[next] === ']') {
        i += 1;
        continue;
      }
    }
    out += char;
    i += 1;
  }
  return out;
}
