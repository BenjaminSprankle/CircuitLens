const { buildLineIndex, offsetToLineCol, parseCssText, parseInlineStyleDecls } = require("./cssAnalyzer");

const MAX_HTML_ELEMENTS = 4000;
const MAX_ATTRS_KEPT = 24;

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);
const TEMPLATE_EXPR_RE = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\$\{[\s\S]*?\}|<%[\s\S]*?%>/;

function hasTemplateSyntax(val) {
  return typeof val === "string" && TEMPLATE_EXPR_RE.test(val);
}

function parseAttributes(rawAttrStr, attrBaseOffset, lineStarts) {
  const attrs = {};
  const attrLocations = {};
  let attrCount = 0;
  const s = String(rawAttrStr || "");
  const n = s.length;
  let i = 0;

  while (i < n) {
    while (i < n && /\s/.test(s[i])) i += 1;
    if (i >= n) break;
    if (s[i] === "/" && s[i + 1] === ">") break;
    if (s[i] === "/") {
      i += 1;
      continue;
    }

    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(s[i])) i += 1;
    const rawName = s.slice(nameStart, i);
    if (!rawName) {
      i += 1;
      continue;
    }
    const name = rawName.toLowerCase();
    const lc = offsetToLineCol(lineStarts, attrBaseOffset + nameStart);

    while (i < n && /\s/.test(s[i])) i += 1;
    let value = "";
    if (i < n && s[i] === "=") {
      i += 1;
      while (i < n && /\s/.test(s[i])) i += 1;
      if (i < n && (s[i] === '"' || s[i] === "'")) {
        const quote = s[i];
        i += 1;
        const valStart = i;
        while (i < n && s[i] !== quote) i += 1;
        value = s.slice(valStart, i);
        if (i < n && s[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < n && !/[\s>]/.test(s[i])) i += 1;
        value = s.slice(valStart, i);
      }
    }

    if (attrCount < MAX_ATTRS_KEPT && !Object.prototype.hasOwnProperty.call(attrs, name)) {
      attrs[name] = value;
      attrLocations[name] = lc;
      attrCount += 1;
    }
  }

  return { attrs, attrLocations };
}

function findTagEnd(src, startIdx) {
  let i = startIdx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n && src[i] !== q) i += 1;
      if (i < n) i += 1;
      continue;
    }
    if (ch === ">") return i;
    i += 1;
  }
  return -1;
}

function findClosingRawTag(src, startIdx, tagName) {
  const re = new RegExp(`</${tagName}\\s*>`, "gi");
  re.lastIndex = startIdx;
  const m = re.exec(src);
  if (!m) return { contentEnd: src.length, afterTag: src.length };
  return { contentEnd: m.index, afterTag: m.index + m[0].length };
}

/**
 * Parse an HTML document statically without ever creating a live DOM or executing scripts.
 * Extracts nested elements, void/comment/style/script boundaries, inline styles, <style> blocks,
 * stylesheet links, navigation links, and an inverted index for fast selector matching.
 */
function parseHtmlText(htmlText, options = {}) {
  const src = String(htmlText || "");
  const lineStarts = buildLineIndex(src);
  const maxElements = Number.isInteger(options.maxElements) ? options.maxElements : MAX_HTML_ELEMENTS;

  const elements = [];
  const byId = new Map();
  const byClass = new Map();
  const byTag = new Map();
  const elementIndices = [];
  const stylesheetLinks = [];
  const navLinks = [];
  const scriptRefs = [];
  const resourceRefs = [];
  const styleBlocks = [];
  const inlineStyles = [];
  let hasDoctype = false;
  let hasHtmlTag = false;
  let hasBodyTag = false;
  let elementsCapped = false;
  let totalElementsSeen = 0;
  let truncatedAtLine = null;

  const openStack = []; // indices into `elements`
  const lastChildByParent = new Map(); // parentIdx (-1 for root) -> last child elementIdx

  function linkSiblingAndParent(elIdx, parentIdx) {
    const prevIdx = lastChildByParent.has(parentIdx) ? lastChildByParent.get(parentIdx) : -1;
    elements[elIdx].prevElementSiblingIdx = prevIdx;
    if (prevIdx !== -1 && elements[prevIdx]) {
      elements[prevIdx].nextElementSiblingIdx = elIdx;
    }
    lastChildByParent.set(parentIdx, elIdx);
    if (parentIdx !== -1 && elements[parentIdx]) {
      elements[parentIdx].childIndices.push(elIdx);
    }
  }

  function addToIndex(elIdx, el) {
    elementIndices.push(elIdx);
    if (!byTag.has(el.tag)) byTag.set(el.tag, []);
    byTag.get(el.tag).push(elIdx);
    if (el.id) {
      if (!byId.has(el.id)) byId.set(el.id, []);
      byId.get(el.id).push(elIdx);
    }
    for (const cls of el.classes) {
      if (!byClass.has(cls)) byClass.set(cls, []);
      byClass.get(cls).push(elIdx);
    }
  }

  const n = src.length;
  let i = 0;

  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) break;

    // HTML comment: <!-- ... -->
    if (src.startsWith("<!--", lt)) {
      const endComment = src.indexOf("-->", lt + 4);
      i = endComment === -1 ? n : endComment + 3;
      continue;
    }

    // Doctype / declaration / processing instruction
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      if (/^<!doctype\b/i.test(src.slice(lt, lt + 12))) hasDoctype = true;
      const gt = src.indexOf(">", lt + 2);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    // Closing tag: </tag>
    if (src[lt + 1] === "/") {
      const gt = src.indexOf(">", lt + 2);
      if (gt === -1) break;
      const closeName = src.slice(lt + 2, gt).trim().toLowerCase().split(/\s+/)[0];
      const closeLc = offsetToLineCol(lineStarts, gt);
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        const elIdx = openStack[s];
        if (elements[elIdx].tag === closeName) {
          for (let k = openStack.length - 1; k >= s; k -= 1) {
            const popped = elements[openStack[k]];
            popped.endLine = closeLc.line;
            popped.endColumn = closeLc.column;
          }
          openStack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening tag: <tag ...>
    const tagMatch = src.slice(lt + 1, lt + 65).match(/^([A-Za-z][A-Za-z0-9:._-]*)/);
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }

    const tag = tagMatch[1].toLowerCase();
    const tagEnd = findTagEnd(src, lt + 1 + tagMatch[1].length);
    if (tagEnd === -1) break;

    const selfClosing = src[tagEnd - 1] === "/";
    const isVoid = VOID_ELEMENTS.has(tag) || selfClosing;
    const rawAttrStr = src.slice(lt + 1 + tagMatch[1].length, selfClosing ? tagEnd - 1 : tagEnd);
    const { attrs, attrLocations } = parseAttributes(rawAttrStr, lt + 1 + tagMatch[1].length, lineStarts);

    const startLc = offsetToLineCol(lineStarts, lt);
    const endTagLc = offsetToLineCol(lineStarts, tagEnd);

    if (tag === "html") hasHtmlTag = true;
    if (tag === "body") hasBodyTag = true;

    const rawId = typeof attrs.id === "string" ? attrs.id.trim() : "";
    const idHasTemplate = hasTemplateSyntax(rawId);
    const cleanId = rawId && !idHasTemplate ? rawId : null;

    const rawClass = typeof attrs.class === "string" ? attrs.class : "";
    const classHasTemplate = hasTemplateSyntax(rawClass);
    const classes = rawClass
      ? rawClass
          .split(/\s+/)
          .map((c) => c.trim())
          .filter((c) => c && !hasTemplateSyntax(c))
      : [];

    const hasTemplateAttr =
      idHasTemplate ||
      classHasTemplate ||
      hasTemplateSyntax(attrs.href) ||
      hasTemplateSyntax(attrs.src) ||
      hasTemplateSyntax(attrs.style);

    let inlineStyle = null;
    if (typeof attrs.style === "string" && attrs.style.trim()) {
      const styleLc = attrLocations.style || startLc;
      const decls = parseInlineStyleDecls(attrs.style, styleLc.line, styleLc.column);
      inlineStyle = {
        text: attrs.style.trim(),
        line: styleLc.line,
        column: styleLc.column,
        declarations: decls,
        hasTemplate: hasTemplateSyntax(attrs.style),
      };
      inlineStyles.push({
        elementIndex: elements.length,
        tag,
        id: cleanId,
        classes,
        ...inlineStyle,
      });
    }

    // Track <link rel="stylesheet" href="...">
    if (tag === "link" && typeof attrs.href === "string") {
      const relTokens = String(attrs.rel || "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (relTokens.includes("stylesheet")) {
        const hrefLc = attrLocations.href || startLc;
        stylesheetLinks.push({
          rawTarget: attrs.href.trim(),
          media: attrs.media ? attrs.media.trim() : "",
          line: hrefLc.line,
          column: hrefLc.column,
          tagLine: startLc.line,
        });
      }
    }

    // Track <a href="..."> and <area href="..."> navigation
    if ((tag === "a" || tag === "area") && typeof attrs.href === "string") {
      const hrefLc = attrLocations.href || startLc;
      navLinks.push({
        tag,
        rawTarget: attrs.href.trim(),
        line: hrefLc.line,
        column: hrefLc.column,
        tagLine: startLc.line,
      });
    }

    // Track <script src="..."> safely (never executed)
    if (tag === "script" && typeof attrs.src === "string") {
      const srcLc = attrLocations.src || startLc;
      scriptRefs.push({
        rawTarget: attrs.src.trim(),
        type: attrs.type ? attrs.type.trim() : "",
        line: srcLc.line,
        column: srcLc.column,
      });
    }

    // Track local asset/resource refs (images, media, icons, preloads, forms)
    if (resourceRefs.length < 240) {
      const pushRes = (rawTarget, attrName, resKind) => {
        const cleanTarget = String(rawTarget || "").trim();
        if (!cleanTarget) return;
        const loc = attrLocations[attrName] || startLc;
        resourceRefs.push({
          kind: resKind,
          tag,
          rawTarget: cleanTarget,
          line: loc.line,
          column: loc.column,
        });
      };
      if ((tag === "img" || tag === "source" || tag === "audio" || tag === "video" || tag === "iframe" || tag === "embed") && typeof attrs.src === "string") {
        pushRes(attrs.src, "src", tag === "img" ? "image" : "media");
      }
      if (tag === "video" && typeof attrs.poster === "string") {
        pushRes(attrs.poster, "poster", "image");
      }
      if (tag === "object" && typeof attrs.data === "string") {
        pushRes(attrs.data, "data", "object");
      }
      if (tag === "form" && typeof attrs.action === "string") {
        pushRes(attrs.action, "action", "form");
      }
      if (tag === "link" && typeof attrs.href === "string") {
        const relTokens = String(attrs.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
        if (!relTokens.includes("stylesheet") && relTokens.some((t) => ["icon", "shortcut", "apple-touch-icon", "preload", "modulepreload", "manifest"].includes(t))) {
          pushRes(attrs.href, "href", "link_asset");
        }
      }
    }

    let parentIdx = openStack.length > 0 ? openStack[openStack.length - 1] : -1;
    let elIdx = -1;
    totalElementsSeen += 1;
    if (elements.length < maxElements) {
      elIdx = elements.length;
      const el = {
        index: elIdx,
        tag,
        id: cleanId,
        classes,
        classSet: new Set(classes),
        attrs,
        attrLocations,
        inlineStyle,
        hasTemplateAttr,
        line: startLc.line,
        column: startLc.column,
        endLine: endTagLc.line,
        endColumn: endTagLc.column,
        parentIdx,
        depth: openStack.length,
        prevElementSiblingIdx: -1,
        nextElementSiblingIdx: -1,
        childIndices: [],
      };
      elements.push(el);
      linkSiblingAndParent(elIdx, parentIdx);
      addToIndex(elIdx, el);
    } else {
      elementsCapped = true;
      if (truncatedAtLine === null) truncatedAtLine = startLc.line;
    }

    // Handle raw-text boundary elements (<script>, <style>, <textarea>, <title>)
    if (!selfClosing && RAW_TEXT_ELEMENTS.has(tag)) {
      const contentStart = tagEnd + 1;
      const { contentEnd, afterTag } = findClosingRawTag(src, contentStart, tag);
      const endRawLc = offsetToLineCol(lineStarts, afterTag > 0 ? afterTag - 1 : contentEnd);
      if (elIdx !== -1) {
        elements[elIdx].endLine = endRawLc.line;
        elements[elIdx].endColumn = endRawLc.column;
      }
      if (tag === "style") {
        const styleContent = src.slice(contentStart, contentEnd);
        const contentLc = offsetToLineCol(lineStarts, contentStart);
        const parsedStyle = parseCssText(styleContent, {
          baseLine: contentLc.line,
          baseCol: contentLc.column,
        });
        styleBlocks.push({
          elementIndex: elIdx,
          line: startLc.line,
          column: startLc.column,
          endLine: endRawLc.line,
          endColumn: endRawLc.column,
          media: attrs.media ? attrs.media.trim() : "",
          parsed: parsedStyle,
        });
      }
      i = afterTag;
      continue;
    }

    if (!isVoid && elIdx !== -1) {
      openStack.push(elIdx);
    }
    i = tagEnd + 1;
  }

  // Close any unclosed elements at EOF
  const eofLc = offsetToLineCol(lineStarts, Math.max(0, src.length - 1));
  for (const idx of openStack) {
    elements[idx].endLine = eofLc.line;
    elements[idx].endColumn = eofLc.column;
  }

  return {
    elements,
    elementIndices,
    byId,
    byClass,
    byTag,
    stylesheetLinks,
    navLinks,
    scriptRefs,
    resourceRefs,
    styleBlocks,
    inlineStyles,
    hasDoctype,
    hasHtmlTag,
    hasBodyTag,
    elementsCapped,
    elementsCapLimit: maxElements,
    totalElementsSeen,
    truncatedAtLine,
    lineCount: lineStarts.length,
  };
}

module.exports = {
  MAX_HTML_ELEMENTS,
  VOID_ELEMENTS,
  parseHtmlText,
  hasTemplateSyntax,
};
