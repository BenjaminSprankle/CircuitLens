const MAX_CSS_RULES = 3000;
const MAX_DECLS_PER_RULE = 24;
const MAX_MATCHES_PER_RULE = 120;
const MAX_UNIVERSAL_SCAN = 1200;

const SKIP_BLOCK_AT_RULES = new Set([
  "keyframes",
  "-webkit-keyframes",
  "-moz-keyframes",
  "-o-keyframes",
  "font-face",
  "property",
  "page",
  "counter-style",
  "font-feature-values",
  "font-palette-values",
  "position-try",
  "view-transition",
]);

const CONDITIONAL_AT_RULES = new Set(["media", "supports", "container", "document"]);

const INTERACTIVE_PSEUDOS = new Set([
  "hover", "focus", "focus-within", "focus-visible", "active", "visited",
  "link", "any-link", "target", "checked", "indeterminate", "disabled",
  "enabled", "read-only", "read-write", "required", "optional", "valid",
  "invalid", "in-range", "out-of-range", "placeholder-shown", "autofill",
  "open", "modal", "fullscreen", "playing", "paused",
]);

const PSEUDO_ELEMENTS = new Set([
  "before", "after", "first-line", "first-letter", "placeholder", "selection",
  "marker", "backdrop", "part", "slotted", "file-selector-button",
]);

function buildLineIndex(text) {
  const s = String(text || "");
  const starts = [0];
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset, baseLine = 1, baseCol = 1) {
  const pos = Math.max(0, offset | 0);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  const relLine = lineIdx + 1;
  const relCol = pos - lineStarts[lineIdx] + 1;
  return {
    line: baseLine + relLine - 1,
    column: relLine === 1 ? baseCol + relCol - 1 : relCol,
  };
}

function skipWsAndComments(src, idx) {
  const n = src.length;
  let i = idx;
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch <= 32) {
      i += 1;
      continue;
    }
    if (ch === 47 && src.charCodeAt(i + 1) === 42) {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function stripCssCommentsPreserveSpaces(src) {
  const s = String(src || "");
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (s[j] === "\\") {
          j += 2;
          continue;
        }
        if (s[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      out.push(s.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i; k < stop; k += 1) {
        out.push(s[k] === "\n" ? "\n" : " ");
      }
      i = stop;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function findMatchingBrace(src, openIdx) {
  const n = src.length;
  let depth = 0;
  let i = openIdx;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return n - 1;
}

function splitTopLevelCommas(text) {
  const s = String(text || "");
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < s.length) {
        if (s[i] === "\\") i += 2;
        else if (s[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "," && paren === 0 && bracket === 0) {
      const seg = s.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
    i += 1;
  }
  const tail = s.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseImportPrelude(prelude) {
  const clean = String(prelude || "").trim();
  const urlMatch = clean.match(/^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)(.*)$/is);
  if (urlMatch) {
    const rawTarget = (urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? "").trim();
    const condition = (urlMatch[4] || "").trim();
    return { rawTarget, form: "url", condition };
  }
  const quoteMatch = clean.match(/^(?:"([^"]*)"|'([^']*)')(.*)$/s);
  if (quoteMatch) {
    const rawTarget = (quoteMatch[1] ?? quoteMatch[2] ?? "").trim();
    const condition = (quoteMatch[3] || "").trim();
    return { rawTarget, form: "quoted", condition };
  }
  return null;
}

function parseCompoundSegment(rawSeg) {
  const s = String(rawSeg || "").trim();
  if (!s) return null;
  let i = 0;
  const n = s.length;
  let tag = null;
  let universal = false;
  const ids = [];
  const classes = [];
  const attrs = [];
  const pseudos = [];

  if (s[i] === "*") {
    universal = true;
    i += 1;
  } else if (/^[A-Za-z_-][A-Za-z0-9_-]*/.test(s.slice(i))) {
    const m = s.slice(i).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
    tag = m[0].toLowerCase();
    i += m[0].length;
  }

  while (i < n) {
    const ch = s[i];
    if (ch === "#") {
      const m = s.slice(i + 1).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
      if (!m) return null;
      ids.push(m[0]);
      i += 1 + m[0].length;
    } else if (ch === ".") {
      const m = s.slice(i + 1).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
      if (!m) return null;
      classes.push(m[0]);
      i += 1 + m[0].length;
    } else if (ch === "[") {
      let j = i + 1;
      while (j < n && s[j] !== "]") {
        if (s[j] === '"' || s[j] === "'") {
          const q = s[j];
          j += 1;
          while (j < n) {
            if (s[j] === "\\") j += 2;
            else if (s[j] === q) {
              j += 1;
              break;
            } else j += 1;
          }
          continue;
        }
        j += 1;
      }
      if (j >= n) return null;
      const inner = s.slice(i + 1, j).trim();
      const am = inner.match(/^([A-Za-z_:][A-Za-z0-9_.:-]*)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]"']+))(?:\s+([iIsS]))?)?$/);
      if (am) {
        attrs.push({
          name: am[1].toLowerCase(),
          op: am[2] || null,
          value: am[2] ? (am[3] ?? am[4] ?? am[5] ?? "") : null,
          caseInsensitive: Boolean(am[6] && am[6].toLowerCase() === "i"),
        });
      } else {
        attrs.push({ name: inner.toLowerCase(), op: null, value: null, unparsed: true });
      }
      i = j + 1;
    } else if (ch === ":") {
      const isDouble = s[i + 1] === ":";
      const startP = i + (isDouble ? 2 : 1);
      const pm = s.slice(startP).match(/^[A-Za-z_-][A-Za-z0-9_-]*/);
      if (!pm) return null;
      const pName = pm[0].toLowerCase();
      let pEnd = startP + pm[0].length;
      let arg = null;
      if (s[pEnd] === "(") {
        let depth = 0;
        let k = pEnd;
        while (k < n) {
          if (s[k] === '"' || s[k] === "'") {
            const q = s[k];
            k += 1;
            while (k < n) {
              if (s[k] === "\\") k += 2;
              else if (s[k] === q) {
                k += 1;
                break;
              } else k += 1;
            }
            continue;
          }
          if (s[k] === "(") depth += 1;
          else if (s[k] === ")" && --depth === 0) {
            arg = s.slice(pEnd + 1, k).trim();
            k += 1;
            break;
          }
          k += 1;
        }
        pEnd = k;
      }
      pseudos.push({ name: pName, isElement: isDouble || PSEUDO_ELEMENTS.has(pName), arg, raw: s.slice(i, pEnd) });
      i = pEnd;
    } else {
      return null;
    }
  }

  return { tag, universal, ids, classes, attrs, pseudos };
}

function parseComplexSelector(selectorText) {
  const s = String(selectorText || "").trim();
  if (!s) return null;
  // Tokenize compound segments and combinators (' ', '>', '+', '~') respecting [], (), quotes
  const segments = [];
  let buf = "";
  let paren = 0;
  let bracket = 0;
  let pendingComb = null;

  const flushSeg = (nextComb) => {
    const segStr = buf.trim();
    buf = "";
    if (!segStr) return true;
    const parsed = parseCompoundSegment(segStr);
    if (!parsed) return false;
    segments.push({ combinator: segments.length === 0 ? null : pendingComb || " ", ...parsed });
    pendingComb = nextComb;
    return true;
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\") j += 2;
        else if (s[j] === q) {
          j += 1;
          break;
        } else j += 1;
      }
      buf += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;

    if (paren === 0 && bracket === 0) {
      if (ch === ">" || ch === "+" || ch === "~") {
        if (!flushSeg(ch)) return null;
        if (segments.length === 0) return null;
        pendingComb = ch;
        i += 1;
        while (i < s.length && /\s/.test(s[i])) i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        if (buf.trim()) {
          let k = i;
          while (k < s.length && /\s/.test(s[k])) k += 1;
          const nextCh = s[k];
          if (nextCh === ">" || nextCh === "+" || nextCh === "~") {
            if (!flushSeg(nextCh)) return null;
            pendingComb = nextCh;
            i = k + 1;
            while (i < s.length && /\s/.test(s[i])) i += 1;
            continue;
          }
          if (!flushSeg(" ")) return null;
          i = k;
          continue;
        }
        i += 1;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }

  if (buf.trim()) {
    if (!flushSeg(null)) return null;
  } else if (pendingComb && pendingComb !== " ") {
    return null;
  }
  if (segments.length === 0) return null;

  // Compute CSS specificity [a, b, c]
  let a = 0;
  let b = 0;
  let c = 0;
  const caveats = [];
  for (const seg of segments) {
    a += seg.ids.length;
    b += seg.classes.length + seg.attrs.length;
    if (seg.tag) c += 1;
    for (const p of seg.pseudos) {
      if (p.isElement) {
        c += 1;
        caveats.push(`Pseudo-element ${p.raw}`);
      } else if (p.name === "where") {
        // :where() adds 0 specificity
        caveats.push(`Pseudo-class ${p.raw}`);
      } else {
        b += 1;
        if (INTERACTIVE_PSEUDOS.has(p.name)) {
          caveats.push(`Interactive/state pseudo ${p.raw}`);
        } else if (p.name !== "first-child" && p.name !== "last-child" && p.name !== "only-child" && p.name !== "root") {
          caveats.push(`Structural/functional pseudo ${p.raw}`);
        }
      }
    }
  }

  return {
    raw: s,
    segments,
    specificity: [a, b, c],
    caveats: Array.from(new Set(caveats)),
  };
}

function parseDeclarations(declBody, lineStarts, bodyStartOffset, baseLine, baseCol) {
  const decls = [];
  const items = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let i = 0;
  while (i < declBody.length) {
    const ch = declBody[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < declBody.length) {
        if (declBody[i] === "\\") i += 2;
        else if (declBody[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === ";" && paren === 0 && bracket === 0) {
      items.push({ text: declBody.slice(start, i), offset: bodyStartOffset + start });
      start = i + 1;
    }
    i += 1;
  }
  if (start < declBody.length) {
    items.push({ text: declBody.slice(start), offset: bodyStartOffset + start });
  }

  for (const item of items) {
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const prop = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if (!prop || !value) continue;
    const important = /\s*!important\s*$/i.test(value);
    if (important) value = value.replace(/\s*!important\s*$/i, "").trim();
    const lc = offsetToLineCol(lineStarts, item.offset, baseLine, baseCol);
    decls.push({ prop, value, important, line: lc.line, column: lc.column });
    if (decls.length >= MAX_DECLS_PER_RULE) break;
  }
  return decls;
}

function splitRuleBodyItems(src, startIdx, endIdx) {
  // Split a block body into statements (`;` terminated) and nested blocks (`{ ... }` terminated)
  const items = [];
  let i = skipWsAndComments(src, startIdx);
  let curStart = i;
  let paren = 0;
  let bracket = 0;

  while (i < endIdx) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < endIdx) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === q) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const endC = src.indexOf("*/", i + 2);
      i = endC === -1 || endC + 2 > endIdx ? endIdx : endC + 2;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (paren === 0 && bracket === 0) {
      if (ch === "{") {
        const closeIdx = Math.min(endIdx - 1, findMatchingBrace(src, i));
        items.push({ kind: "block", headerStart: curStart, openBrace: i, closeBrace: closeIdx });
        i = skipWsAndComments(src, closeIdx + 1);
        curStart = i;
        continue;
      }
      if (ch === ";") {
        items.push({ kind: "stmt", start: curStart, end: i });
        i = skipWsAndComments(src, i + 1);
        curStart = i;
        continue;
      }
    }
    i += 1;
  }
  const tail = src.slice(curStart, endIdx).trim();
  if (tail) {
    items.push({ kind: "stmt", start: curStart, end: endIdx });
  }
  return items;
}

function expandNestedSelector(parentSelectors, childText) {
  const childList = splitTopLevelCommas(childText);
  if (!parentSelectors || parentSelectors.length === 0) return childList;
  const expanded = [];
  for (const p of parentSelectors) {
    for (const c of childList) {
      if (expanded.length >= 16) break;
      if (c.includes("&")) {
        expanded.push(c.replace(/&/g, parentSelectors.length > 1 ? `:is(${p})` : p));
      } else {
        expanded.push(`${p} ${c}`);
      }
    }
  }
  return expanded;
}

/**
 * Parse CSS source text into @imports, at-rules, and selector rules with exact 1-based line/column positions.
 * Never executes anything and handles comments, strings, nested at-rules, and CSS nesting safely.
 */
function parseCssText(cssText, options = {}) {
  const raw = String(cssText || "");
  const baseLine = Number.isInteger(options.baseLine) ? options.baseLine : 1;
  const baseCol = Number.isInteger(options.baseCol) ? options.baseCol : 1;
  const maxRules = Number.isInteger(options.maxRules) && options.maxRules > 0 ? options.maxRules : MAX_CSS_RULES;
  const lineStarts = buildLineIndex(raw);
  const clean = stripCssCommentsPreserveSpaces(raw);

  const imports = [];
  const atRules = [];
  const rules = [];
  const assetUrls = [];
  let rulesCapped = false;
  let totalRulesSeen = 0;
  let truncatedAtLine = null;

  function walkBlock(startIdx, endIdx, atRuleStack, parentSelectors) {
    const items = splitRuleBodyItems(clean, startIdx, endIdx);
    const localDeclChunks = [];

    for (const item of items) {
      if (item.kind === "stmt") {
        const stmt = clean.slice(item.start, item.end).trim();
        if (!stmt) continue;
        if (stmt.startsWith("@")) {
          const lc = offsetToLineCol(lineStarts, item.start, baseLine, baseCol);
          const atMatch = stmt.match(/^@([A-Za-z_-][A-Za-z0-9_-]*)\b([\s\S]*)$/);
          if (atMatch && atMatch[1].toLowerCase() === "import") {
            const parsedImp = parseImportPrelude(atMatch[2]);
            if (parsedImp && parsedImp.rawTarget) {
              imports.push({
                ...parsedImp,
                line: lc.line,
                column: lc.column,
              });
            }
          }
        } else if (parentSelectors && parentSelectors.length > 0) {
          localDeclChunks.push({ text: stmt, offset: item.start });
        }
        continue;
      }

      // Block item
      const header = clean.slice(item.headerStart, item.openBrace).trim();
      const startLc = offsetToLineCol(lineStarts, item.headerStart, baseLine, baseCol);
      const endLc = offsetToLineCol(lineStarts, item.closeBrace, baseLine, baseCol);

      if (header.startsWith("@")) {
        const atMatch = header.match(/^@([A-Za-z_-][A-Za-z0-9_-]*)\b([\s\S]*)$/);
        const atName = atMatch ? atMatch[1].toLowerCase() : "";
        const prelude = atMatch ? atMatch[2].replace(/\s+/g, " ").trim() : "";

        if (SKIP_BLOCK_AT_RULES.has(atName)) {
          atRules.push({
            name: `@${atName}`,
            prelude,
            fullHeader: `@${atName}${prelude ? " " + prelude : ""}`,
            line: startLc.line,
            column: startLc.column,
            endLine: endLc.line,
            endColumn: endLc.column,
            isConditional: false,
            skippedBody: true,
          });
          continue;
        }

        const fullHeader = `@${atName}${prelude ? " " + prelude : ""}`;
        const isConditional = CONDITIONAL_AT_RULES.has(atName);
        atRules.push({
          name: `@${atName}`,
          prelude,
          fullHeader,
          line: startLc.line,
          column: startLc.column,
          endLine: endLc.line,
          endColumn: endLc.column,
          isConditional,
          skippedBody: false,
        });
        if (atRuleStack.length < 16) {
          walkBlock(item.openBrace + 1, item.closeBrace, [...atRuleStack, fullHeader], parentSelectors);
        }
        continue;
      }

      // Style rule
      totalRulesSeen += 1;
      if (rules.length >= maxRules) {
        rulesCapped = true;
        if (truncatedAtLine === null) truncatedAtLine = startLc.line;
        continue;
      }

      const cleanHeader = header.replace(/\s+/g, " ").trim();
      if (!cleanHeader) continue;
      const effectiveSelectors = parentSelectors && parentSelectors.length > 0
        ? expandNestedSelector(parentSelectors, cleanHeader)
        : splitTopLevelCommas(cleanHeader);

      const ruleDecls = [];
      const bodyItems = splitRuleBodyItems(clean, item.openBrace + 1, item.closeBrace);
      for (const bi of bodyItems) {
        if (bi.kind === "stmt") {
          const stmtText = clean.slice(bi.start, bi.end);
          const parsed = parseDeclarations(stmtText, lineStarts, bi.start, baseLine, baseCol);
          for (const d of parsed) {
            if (ruleDecls.length < MAX_DECLS_PER_RULE) ruleDecls.push(d);
            if (assetUrls.length < 160 && /url\(/i.test(d.value)) {
              const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
              let um;
              while ((um = urlRe.exec(d.value)) !== null) {
                const rawTarget = (um[1] ?? um[2] ?? um[3] ?? "").trim();
                if (rawTarget && assetUrls.length < 160) {
                  assetUrls.push({ kind: "css_url", rawTarget, prop: d.prop, line: d.line, column: d.column });
                }
              }
            }
          }
        }
      }

      const parsedSelectors = [];
      for (const selStr of effectiveSelectors) {
        const parsed = parseComplexSelector(selStr);
        parsedSelectors.push(parsed || { raw: selStr, unparsed: true, segments: [], specificity: [0, 0, 0], caveats: ["Complex or dynamic selector syntax"] });
      }

      const conditionalRules = atRuleStack.filter((r) => {
        const nm = r.slice(1).split(/[\s(]/)[0].toLowerCase();
        return CONDITIONAL_AT_RULES.has(nm);
      });

      rules.push({
        selectorText: effectiveSelectors.join(", "),
        rawHeader: cleanHeader,
        selectors: parsedSelectors,
        atRuleContext: atRuleStack.slice(),
        conditionalContexts: conditionalRules,
        isNestedRule: Boolean(parentSelectors && parentSelectors.length > 0),
        declarations: ruleDecls,
        line: startLc.line,
        column: startLc.column,
        endLine: endLc.line,
        endColumn: endLc.column,
      });

      // Recurse into nested CSS rules / nested at-rules inside this rule
      if (bodyItems.some((bi) => bi.kind === "block") && atRuleStack.length < 16) {
        walkBlock(item.openBrace + 1, item.closeBrace, atRuleStack, effectiveSelectors);
      }
    }
    return localDeclChunks;
  }

  walkBlock(0, clean.length, [], null);

  return {
    imports,
    atRules,
    rules,
    assetUrls,
    rulesCapped,
    rulesCapLimit: maxRules,
    totalRulesSeen,
    truncatedAtLine,
    parseDeclarationsOnly: (text) => parseDeclarations(text, buildLineIndex(text), 0, 1, 1),
  };
}

function parseInlineStyleDecls(styleText, line = 1, column = 1) {
  const s = String(styleText || "");
  return parseDeclarations(stripCssCommentsPreserveSpaces(s), buildLineIndex(s), 0, line, column);
}

function matchAttr(el, attr) {
  if (!el || !el.attrs) return false;
  if (attr.unparsed) return false;
  const hasAttr = Object.prototype.hasOwnProperty.call(el.attrs, attr.name);
  if (!hasAttr) return false;
  if (!attr.op) return true;
  let actual = String(el.attrs[attr.name] ?? "");
  let expected = String(attr.value ?? "");
  if (attr.caseInsensitive) {
    actual = actual.toLowerCase();
    expected = expected.toLowerCase();
  }
  switch (attr.op) {
    case "=": return actual === expected;
    case "~=": return expected.length > 0 && !/\s/.test(expected) && actual.split(/\s+/).includes(expected);
    case "|=": return actual === expected || actual.startsWith(`${expected}-`);
    case "^=": return expected.length > 0 && actual.startsWith(expected);
    case "$=": return expected.length > 0 && actual.endsWith(expected);
    case "*=": return expected.length > 0 && actual.includes(expected);
    default: return false;
  }
}

function matchCompoundSegment(el, seg, htmlIndex) {
  if (!el || !seg) return { matched: false, caveats: [] };
  if (seg.tag && el.tag !== seg.tag) return { matched: false, caveats: [] };
  for (const id of seg.ids) {
    if (el.id !== id) return { matched: false, caveats: [] };
  }
  for (const cls of seg.classes) {
    if (!el.classSet || !el.classSet.has(cls)) return { matched: false, caveats: [] };
  }
  for (const attr of seg.attrs) {
    if (!matchAttr(el, attr)) return { matched: false, caveats: [] };
  }

  const caveats = [];
  for (const p of seg.pseudos) {
    if (p.isElement) {
      caveats.push(`Pseudo-element ${p.raw}`);
      continue;
    }
    if (INTERACTIVE_PSEUDOS.has(p.name)) {
      caveats.push(`Interactive/state pseudo ${p.raw}`);
      continue;
    }
    if (p.name === "root") {
      if (el.tag !== "html") return { matched: false, caveats: [] };
      continue;
    }
    if (p.name === "first-child") {
      if (el.prevElementSiblingIdx !== -1) return { matched: false, caveats: [] };
      continue;
    }
    if (p.name === "last-child") {
      if (el.nextElementSiblingIdx !== -1) return { matched: false, caveats: [] };
      continue;
    }
    if (p.name === "only-child") {
      if (el.prevElementSiblingIdx !== -1 || el.nextElementSiblingIdx !== -1) return { matched: false, caveats: [] };
      continue;
    }
    if (p.name === "not" && p.arg) {
      const innerList = splitTopLevelCommas(p.arg);
      let anyInnerParsed = false;
      for (const inner of innerList) {
        const parsedInner = parseCompoundSegment(inner);
        if (!parsedInner) {
          caveats.push(`Complex :not(${p.arg})`);
          anyInnerParsed = false;
          break;
        }
        anyInnerParsed = true;
        const m = matchCompoundSegment(el, parsedInner, htmlIndex);
        if (m.matched) return { matched: false, caveats: [] };
      }
      if (!anyInnerParsed && innerList.length > 0 && caveats.length === 0) {
        caveats.push(`Complex :not(${p.arg})`);
      }
      continue;
    }
    if ((p.name === "is" || p.name === "where") && p.arg) {
      const innerList = splitTopLevelCommas(p.arg);
      let allParsed = innerList.length > 0;
      let anyMatched = false;
      for (const inner of innerList) {
        const parsedInner = parseCompoundSegment(inner);
        if (!parsedInner) {
          allParsed = false;
          break;
        }
        if (matchCompoundSegment(el, parsedInner, htmlIndex).matched) {
          anyMatched = true;
          break;
        }
      }
      if (allParsed) {
        if (!anyMatched) return { matched: false, caveats: [] };
      } else {
        caveats.push(`Complex ${p.raw}`);
      }
      continue;
    }
    // Un-evaluated structural/dynamic pseudo (:nth-child, :has, etc.) -> honest caveat instead of false certainty
    caveats.push(`Dynamic/structural pseudo ${p.raw}`);
  }

  return { matched: true, caveats };
}

function matchSelectorRightToLeft(elIdx, segments, segIdx, htmlIndex, depthGuard = 0) {
  if (depthGuard > 64) return { matched: false, caveats: [] };
  const el = htmlIndex.elements[elIdx];
  if (!el) return { matched: false, caveats: [] };
  const seg = segments[segIdx];
  const curMatch = matchCompoundSegment(el, seg, htmlIndex);
  if (!curMatch.matched) return { matched: false, caveats: [] };

  if (segIdx === 0) {
    return { matched: true, caveats: curMatch.caveats };
  }

  const comb = seg.combinator || " ";
  const prevSegIdx = segIdx - 1;

  if (comb === ">") {
    if (el.parentIdx === -1) return { matched: false, caveats: [] };
    const pm = matchSelectorRightToLeft(el.parentIdx, segments, prevSegIdx, htmlIndex, depthGuard + 1);
    if (!pm.matched) return { matched: false, caveats: [] };
    return { matched: true, caveats: [...pm.caveats, ...curMatch.caveats] };
  }

  if (comb === " ") {
    let anc = el.parentIdx;
    let steps = 0;
    while (anc !== -1 && steps++ < 128) {
      const am = matchSelectorRightToLeft(anc, segments, prevSegIdx, htmlIndex, depthGuard + 1);
      if (am.matched) {
        return { matched: true, caveats: [...am.caveats, ...curMatch.caveats] };
      }
      anc = htmlIndex.elements[anc]?.parentIdx ?? -1;
    }
    return { matched: false, caveats: [] };
  }

  if (comb === "+") {
    if (el.prevElementSiblingIdx === -1) return { matched: false, caveats: [] };
    const sm = matchSelectorRightToLeft(el.prevElementSiblingIdx, segments, prevSegIdx, htmlIndex, depthGuard + 1);
    if (!sm.matched) return { matched: false, caveats: [] };
    return { matched: true, caveats: [...sm.caveats, ...curMatch.caveats] };
  }

  if (comb === "~") {
    let sib = el.prevElementSiblingIdx;
    let steps = 0;
    while (sib !== -1 && steps++ < 256) {
      const sm = matchSelectorRightToLeft(sib, segments, prevSegIdx, htmlIndex, depthGuard + 1);
      if (sm.matched) {
        return { matched: true, caveats: [...sm.caveats, ...curMatch.caveats] };
      }
      sib = htmlIndex.elements[sib]?.prevElementSiblingIdx ?? -1;
    }
    return { matched: false, caveats: [] };
  }

  return { matched: false, caveats: [] };
}

/**
 * Match a parsed complex selector against an indexed HTML document in sub-quadratic time.
 * Only evaluates candidates matching the rightmost compound's most selective key (#id -> .class -> tag).
 */
function matchParsedSelectorToHtml(parsedSelector, rule, htmlIndex, maxMatches = MAX_MATCHES_PER_RULE) {
  if (!parsedSelector || parsedSelector.unparsed || !parsedSelector.segments || parsedSelector.segments.length === 0) {
    return { matches: [], scanTruncated: false };
  }
  const subject = parsedSelector.segments[parsedSelector.segments.length - 1];
  let candidates = null;
  let scanTruncated = false;

  if (subject.ids.length > 0) {
    candidates = htmlIndex.byId.get(subject.ids[0]) || [];
  } else if (subject.classes.length > 0) {
    let best = null;
    for (const cls of subject.classes) {
      const bucket = htmlIndex.byClass.get(cls) || [];
      if (best === null || bucket.length < best.length) best = bucket;
    }
    candidates = best || [];
  } else if (subject.tag) {
    candidates = htmlIndex.byTag.get(subject.tag) || [];
  } else {
    candidates = htmlIndex.elementIndices.slice(0, MAX_UNIVERSAL_SCAN);
    if (htmlIndex.elementIndices.length > MAX_UNIVERSAL_SCAN) scanTruncated = true;
  }

  const matches = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const elIdx = candidates[i];
    const el = htmlIndex.elements[elIdx];
    if (!el) continue;
    const res = matchSelectorRightToLeft(elIdx, parsedSelector.segments, parsedSelector.segments.length - 1, htmlIndex, 0);
    if (!res.matched) continue;

    const allCaveats = [
      ...(rule?.conditionalContexts || []).map((c) => `Conditional on ${c}`),
      ...res.caveats,
      ...(el.hasTemplateAttr ? ["Element uses template expression(s) — runtime classes/attributes may differ"] : []),
    ];
    const uniqueCaveats = Array.from(new Set(allCaveats));
    matches.push({
      elementIndex: elIdx,
      element: el,
      selector: parsedSelector.raw,
      specificity: parsedSelector.specificity,
      certainty: uniqueCaveats.length > 0 ? "conditional" : "direct",
      caveats: uniqueCaveats,
    });
    if (matches.length >= maxMatches) {
      scanTruncated = true;
      break;
    }
  }
  return { matches, scanTruncated };
}

module.exports = {
  MAX_CSS_RULES,
  MAX_MATCHES_PER_RULE,
  buildLineIndex,
  offsetToLineCol,
  parseCssText,
  parseInlineStyleDecls,
  parseComplexSelector,
  matchParsedSelectorToHtml,
};
