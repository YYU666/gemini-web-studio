// Strict reader for the native Gemini copy dialect. No DOM, resources or
// script evaluation. The clipboard HTML is a second format of the same copy,
// not an independent source. Never use it to construct the returned answer.
function requireMatch(ok) {
  if (!ok) throw Object.assign(new Error('MARKDOWN_MISMATCH'), { status: 'MARKDOWN_MISMATCH' });
}

function decode(text) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return text.replace(/&(?:#x([a-f0-9]+)|#(\d+)|([a-z]+));/giu, (_, hex, dec, key) => {
    if (key) {
      requireMatch(Object.hasOwn(entities, key));
      return entities[key];
    }
    const cp = Number.parseInt(hex || dec, hex ? 16 : 10);
    requireMatch(cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff));
    return String.fromCodePoint(cp);
  });
}

function parseFragment(html) {
  requireMatch(typeof html === 'string' && html.length <= 8_000_000 && !html.includes('\0'));
  const root = { children: [] };
  const stack = [root];
  const token = /<!---->|<\/([a-z][\w-]*)>|<([a-z][\w-]*)|([^<]+)/uy;
  const attr = /\s+([:\w-]+)="([^"]*)"/uy;
  let pos = 0, count = 0;
  while (pos < html.length) {
    token.lastIndex = pos;
    const match = token.exec(html);
    requireMatch(match && ++count <= 100_000 && stack.length <= 64);
    pos = token.lastIndex;
    const [, close, tag, text] = match;
    const parent = stack.at(-1);
    if (close) {
      requireMatch(stack.length > 1 && stack.pop().tag === close);
      if (parent.hidden) requireMatch(!parent.children.length);
    } else if (text) {
      parent.children.push({ tag: '#', text: decode(text.replace(/\r\n/g, '\n')) });
    } else if (tag) {
      const node = { tag, children: [], classes: [] };
      const seen = new Set();
      while (html[pos] !== '>') {
        attr.lastIndex = pos;
        const pair = attr.exec(html);
        requireMatch(pair && !seen.has(pair[1]) && !/^on/i.test(pair[1]));
        const [, key, val] = pair;
        seen.add(key);
        pos = attr.lastIndex;
        if (key === 'class') node.classes = val.split(/\s+/u);
        if (key === 'data-math') node.math = decode(val);
        if (key === 'start') node.start = val;
        if (key === 'hidden' || (key === 'style' && /display:\s*none|visibility:\s*hidden/iu.test(val))) node.hidden = true;
        if (key === 'rowspan' || key === 'colspan') requireMatch(val === '1');
      }
      pos++;
      if (node.math !== undefined || node.classes.includes('math-inline')) {
        requireMatch(tag === 'span' && node.classes.includes('math-inline') && node.math);
      }
      parent.children.push(node);
      if (tag !== 'br') stack.push(node);
    }
  }
  requireMatch(stack.length === 1 && root.children.length === 1);
  let panel = root.children[0];
  if (panel.tag === 'html') {
    const [head, body] = panel.children;
    requireMatch(panel.children.length === 2 && head.tag === 'head' && !head.children.length &&
      body.tag === 'body' && body.children.length === 1);
    panel = body.children[0];
  }
  requireMatch(panel.tag === 'div' && panel.classes.includes('markdown-main-panel'));
  return panel;
}

// Recognize only expressions whose accessible rendering is known. For a
// fraction the accessibility tree emits the numerator then the denominator.
function renderFormula(source) {
  requireMatch(source.length <= 512 && source.trim() === source);
  const symbols = { in: '∈', vert: '∣', nabla: '∇', approx: '≈', times: '×' };
  let at = 0;
  function group(depth) {
    requireMatch(depth < 12 && source[at++] === '{');
    let value = '';
    while (at < source.length && source[at] !== '}') value += atom(depth + 1);
    requireMatch(source[at++] === '}');
    return value;
  }
  function atom(depth) {
    const ch = source[at++];
    if (ch === ' ') return '';
    if (ch === '\\') {
      const cmd = /^[a-z]+/u.exec(source.slice(at))?.[0];
      requireMatch(cmd);
      at += cmd.length;
      if (cmd === 'frac') {
        const top = group(depth), bottom = group(depth);
        requireMatch(top && bottom);
        return top + bottom;
      }
      if (cmd === 'text') {
        const literal = /^\{([a-zA-Z0-9]+)\}/u.exec(source.slice(at));
        requireMatch(literal);
        at += literal[0].length;
        return literal[1];
      }
      requireMatch(Object.hasOwn(symbols, cmd));
      if (cmd === 'vert' && source.startsWith('{}', at)) at += 2;
      return symbols[cmd];
    }
    if (ch === '_' || ch === '^') {
      requireMatch(at > 1 && /[a-zA-Z0-9)\]}]/u.test(source[at - 2]) && at < source.length);
      const sub = source[at] === '{' ? group(depth) : atom(depth);
      requireMatch(sub);
      return sub;
    }
    if (/[a-zA-Z]/u.test(ch)) {
      if (ch === 'h') return 'ℎ';
      return String.fromCodePoint(ch.charCodeAt(0) + (ch < 'a' ? 0x1d434 - 65 : 0x1d44e - 97));
    }
    requireMatch(/[0-9(),.<=>+\u005b\u005d-]/u.test(ch));
    return ch === '-' ? '−' : ch;
  }
  let result = '';
  while (at < source.length) result += atom(0);
  requireMatch(result);
  return result;
}

function literal(node) {
  requireMatch(node.children.length === 1 && node.children[0].tag === '#');
  return node.children[0].text;
}

function isCitationCarousel(node) {
  return node.tag === 'sources-carousel-inline' &&
    node.children.every(c => (c.tag === '#' && /^\s+$/u.test(c.text)) || (c.tag === 'source-inline-chip' && !c.children.length));
}

function inline(nodes, table = false) {
  const parts = [];
  function visit(node) {
    const { tag, children, math } = node;
    if (tag === '#') {
      requireMatch(!node.text.includes('$'));
      parts.push({ raw: node.text, text: node.text });
    } else if (math) {
      const raw = '$' + math + '$';
      requireMatch(literal(node) === raw);
      parts.push({ raw, text: renderFormula(math), formula: true });
    } else if (tag === 'code') {
      const text = literal(node);
      requireMatch(text && !text.includes('`') && !text.includes('\n'));
      parts.push({ raw: '`' + text + '`', text, code: true });
    } else if (tag === 'response-element' && node.classes.includes('no-md') &&
        children.length === 1 && children[0].tag === 'source-footnote' &&
        children[0].children.every(c => c.tag === 'sup' && !c.children.length)) {
      // Empty inline citation footnote marker attached to a file reference.
    } else if (isCitationCarousel(node)) {
      for (const c of children) {
        if (c.tag === '#') parts.push({ raw: '', text: c.text });
      }
    } else if (table && tag === 'br') {
      parts.push({ raw: ' ', text: '\n', br: true });
    } else {
      requireMatch(['b', 'i', 'span'].includes(tag) || (table && ['div', 'strong'].includes(tag)));
      const marker = tag === 'b' ? '**' : tag === 'i' ? '*' : '';
      if (marker) parts.push({ raw: marker, text: '' });
      children.forEach(visit);
      if (marker) parts.push({ raw: marker, text: '' });
    }
  }
  nodes.forEach(visit);
  const raw = parts.map((p, i) => p.br && (parts[i + 1]?.br || i === parts.length - 1) ? '' : p.raw).join('');
  const text = parts.map(p => p.text).join('');
  return { raw, text, parts, count: parts.filter(p => p.formula).length };
}

// Gemini may close bold before the backtick of the final code run.
export function canonicalCodeClosure(line) {
  return line.replace(/`[^`]+`|(?<![*\\])\*\*([^*`\\\n]+ )`([^`*\\\n]+)\*\*`(?!`)/gu,
    (match, label, code) => label ? '**' + label + '`' + code + '`**' : match);
}

function verifyTable(table, grid, node) {
  const [head, body] = node.children;
  requireMatch(table && grid && table.rows === grid.rows && table.columns === grid.columns &&
    Array.isArray(grid.cells) && Array.isArray(grid.ranges) && grid.cells.length === table.cells.length &&
    grid.ranges.length === grid.cells.length && node.children.length === 2 &&
    head.tag === 'thead' && head.children.length === 1 && body.tag === 'tbody' &&
    body.children.length + 1 === table.rows);
  const name = s => s.trim().replace(/\s+/gu, ' ');
  let i = 0, count = 0, placeholders = 0;
  for (const row of [...head.children, ...body.children]) {
    requireMatch(row.tag === 'tr' && row.children.length === table.columns);
    for (const cell of row.children) {
      requireMatch(cell.tag === 'td');
      const value = inline(cell.children, true);
      requireMatch(value.raw === canonicalCodeClosure(table.cells[i]));
      const range = grid.ranges[i], pieces = grid.cells[i++];
      requireMatch(Array.isArray(pieces) && pieces.every(x => typeof x === 'string') && typeof range === 'string');
      const actual = pieces.join('');
      const parts = value.parts;
      const project = (padded, hidden, compact) => parts.map((p, j) => {
        if (p.formula && hidden) return padded ? '' : '\n';
        if (p.br && j === parts.length - 1) return '';
        if (p.code && padded) return ' ' + p.text + ' ';
        if (compact && parts[j - 1]?.code && p.text === ' ' && parts[j + 1]?.formula) return '';
        return p.text;
      }).join('');
      const matches = hidden => {
        const expected = project(false, hidden, false);
        return (range === expected || (hidden && range === project(false, true, true))) &&
          (name(actual) === name(expected) || name(actual) === name(project(true, hidden, false)));
      };
      if (!matches(false)) {
        // An inaccessible inline math object occupies a newline in the
        // item's own TextPattern range, between two nonempty text anchors.
        requireMatch(value.count && matches(true));
        let anchored = false;
        for (const p of parts) {
          if (p.formula) {
            requireMatch(anchored);
            anchored = false;
          } else if (!p.br && p.text.trim()) anchored = true;
        }
        requireMatch(anchored);
        placeholders += value.count;
      }
      count += value.count;
    }
  }
  return { count, placeholders };
}

function codeBlock(node) {
  let box = node;
  for (const tag of ['code-block', 'div']) {
    requireMatch(box.children.length === 1 && box.children[0].tag === tag);
    box = box.children[0];
  }
  requireMatch(box.classes.includes('code-block'));
  while (box.children.length === 1 && box.children[0].tag === 'div') box = box.children[0];
  const [header, pre] = box.children;
  requireMatch(box.children.length === 2 && header.tag === 'div' && header.classes.includes('code-block-decoration') &&
    header.children.length === 2 && header.children[0].tag === 'span' && !header.children[0].math &&
    header.children[1].tag === 'div' &&
    header.children[1].children.length && pre.tag === 'pre' &&
    pre.children.length === 1 && pre.children[0].tag === 'code');
  let buttons = 0;
  function control(n) {
    requireMatch(['div', 'gem-icon-button', 'button', 'gem-icon', 'mat-icon', 'span'].includes(n.tag) && !n.math);
    if (n.tag === 'button') buttons++;
    n.children.forEach(control);
  }
  control(header.children[1]);
  requireMatch(buttons > 0);
  function code(n) {
    if (n.tag === '#') return n.text;
    requireMatch(n.tag === 'span' && !n.math);
    return n.children.map(code).join('');
  }
  return { label: literal(header.children[0]), code: pre.children[0].children.map(code).join('') };
}

export function verifyMathCopy(blocks, { html, fragments, codeRanges = [] }) {
  const panel = parseFragment(html);
  requireMatch(Array.isArray(fragments) && Array.isArray(codeRanges));
  let block = 0, index = 0, count = 0, placeholders = 0, codeIndex = 0;
  let remaining = '';
  function consume(value) {
    requireMatch(value.length);
    let at = 0;
    while (at < value.length) {
      const piece = fragments[index++];
      requireMatch(typeof piece === 'string' && value.startsWith(piece, at));
      at += piece.length;
    }
  }
  function prose(node, prefix) {
    if (!remaining) remaining = blocks[block++]?.text;
    requireMatch(remaining);
    // Isolated horizontal rules have no text in Chromium's native copy.
    if (prefix.startsWith('#') && index) remaining = remaining.replace(/^\n+---\n\n/u, '');
    remaining = remaining.replace(/^\n+/u, '');
    const value = inline(node.children);
    const line = prefix + value.raw;
    const source = remaining.slice(0, line.length);
    requireMatch(canonicalCodeClosure(source) === line && remaining[line.length] === '\n');
    remaining = remaining.slice(line.length + 1);
    count += value.count;
    if (prefix.startsWith('#') && value.parts.some(p => p.code)) {
      const padded = value.parts.map(p => p.code ? ' ' + p.text + ' ' : p.text).join('').trim().replace(/\s+/gu, ' ');
      if (typeof fragments[index] === 'string' && fragments[index].trim().replace(/\s+/gu, ' ') === padded &&
          !value.text.startsWith(fragments[index])) {
        index++;
        return;
      }
    }
    consume(value.text);
  }
  function consumeCarousel(node) {
    const ws = node.children.filter(c => c.tag === '#').map(c => c.text).join('');
    if (ws) consume(ws);
  }
  function list(node, depth = 0) {
    requireMatch(depth < 12 && node.children.length && (!node.start || node.start === '1'));
    let liIndex = 0;
    for (const item of node.children) {
      if (isCitationCarousel(item)) { consumeCarousel(item); continue; }
      requireMatch(item.tag === 'li' && item.children[0]?.tag === 'p');
      prose(item.children[0], node.tag === 'ol' ? (++liIndex) + '. ' : '* ');
      for (const sub of item.children.slice(1)) {
        if (isCitationCarousel(sub)) { consumeCarousel(sub); continue; }
        requireMatch(sub.tag === 'ul' || sub.tag === 'ol');
        list(sub, depth + 1);
      }
    }
  }
  function finishProse() {
    requireMatch(/^\n*$/u.test(remaining));
    remaining = '';
    if (blocks[block]?.text && /^\n+$/u.test(blocks[block].text)) block++;
  }
  for (const [j, node] of panel.children.entries()) {
    const tag = node.tag;
    if (tag === 'br') continue;
    if (isCitationCarousel(node)) { consumeCarousel(node); continue; }
    if (tag === 'div' && node.classes.includes('attachment-container')) {
      const follow = node.children[0]?.children[0];
      requireMatch(j === panel.children.length - 1 && node.children.length === 1 &&
        node.children[0].tag === 'response-element' && node.children[0].children.length === 1 &&
        follow?.tag === 'follow-up' && !follow.children.length);
    } else if (tag === 'div' || tag === 'p') prose(node, '');
    else if (/^h[1-6]$/u.test(tag)) prose(node, '#'.repeat(Number(tag[1])) + ' ');
    else if (tag === 'ul' || tag === 'ol') list(node);
    else if (tag === 'table') {
      finishProse();
      const verified = verifyTable(blocks[block++], fragments[index++], node);
      count += verified.count;
      placeholders += verified.placeholders;
    } else if (tag === 'response-element') {
      finishProse();
      const { label, code } = codeBlock(node);
      const range = codeRanges[codeIndex++];
      requireMatch(range?.start === index && fragments[index++] === label && blocks[block++]?.code === code);
      consume(code);
      requireMatch(index === range.start + 1 + range.count);
    } else requireMatch(false);
  }
  finishProse();
  requireMatch(count > 0 && block === blocks.length && index === fragments.length && codeIndex === codeRanges.length);
  return { source: 'native-markdown+same-copy-html', count, placeholders,
    uiVerification: 'UIA 核实可见文本和位置，公式源由原生 Markdown 与同次 HTML 核对' };
}
