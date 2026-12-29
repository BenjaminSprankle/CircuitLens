const fs = require("fs");
const path = require("path");
const { isIgnoredDirName, toPosixRel } = require("./languageRouter");

const MAX_CONFIG_READ_BYTES = 256 * 1024;
const MAX_SCAN_DIRS = 4000;
const EXTERNAL_URL_RE = /^(?:https?:|mailto:|tel:|javascript:|data:|blob:|about:|file:|ftp:|wss?:|\/\/)/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]|^\\\\/;
const TEMPLATE_EXPR_RE = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\$\{[\s\S]*?\}|<%[\s\S]*?%>/;

function hasTemplateSyntax(val) {
  return typeof val === "string" && TEMPLATE_EXPR_RE.test(val);
}

function isSafeWorkspaceDirectory(workspaceRoot, relPosix) {
  const clean = String(relPosix || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (clean === "" || clean === ".") {
    try {
      const st = fs.lstatSync(path.resolve(workspaceRoot));
      return !st.isSymbolicLink() && st.isDirectory();
    } catch (_) {
      return false;
    }
  }
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || isIgnoredDirName(p))) {
    return false;
  }
  let cur = path.resolve(workspaceRoot);
  try {
    for (const seg of parts) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    return toPosixRel(workspaceRoot, cur) === parts.join("/");
  } catch (_) {
    return false;
  }
}

/**
 * Validate a workspace-relative directory path for use as a served root.
 * Rejects remote URLs, traversal, absolute OS paths, symlinks, ignored dirs, and missing directories.
 */
function validateWorkspaceSubdir(workspaceRoot, rawDir, baseRelDir = "") {
  if (typeof rawDir !== "string") return { ok: false, reason: "Non-string served root path" };
  const trimmed = rawDir.trim();
  if (!trimmed) return { ok: false, reason: "Empty served root path" };
  if (trimmed.includes("\0")) return { ok: false, reason: "Null byte in served root path" };
  if (EXTERNAL_URL_RE.test(trimmed)) return { ok: false, reason: `Remote/nonlocal root rejected (${trimmed})` };
  if (WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/")) {
    return { ok: false, reason: `Absolute filesystem root rejected (${trimmed})` };
  }
  const slashed = trimmed.replace(/\\/g, "/");
  if (slashed.split("/").some((s) => s === "..") && !baseRelDir) {
    return { ok: false, reason: `Traversal root rejected (${trimmed})` };
  }

  const baseNorm = baseRelDir ? String(baseRelDir).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  const joined = baseNorm ? path.posix.join(baseNorm, slashed) : slashed;
  const norm = path.posix.normalize(joined).replace(/\/+$/, "");
  const relPosix = norm === "." ? "" : norm;

  if (relPosix === ".." || relPosix.startsWith("../") || path.posix.isAbsolute(relPosix)) {
    return { ok: false, reason: `Served root escapes workspace (${trimmed})` };
  }
  if (!isSafeWorkspaceDirectory(workspaceRoot, relPosix)) {
    return { ok: false, reason: `Served root missing, ignored, or symlinked (${relPosix || "."})` };
  }
  return { ok: true, relPosix };
}

function normalizeUrlPrefix(rawPrefix) {
  if (rawPrefix === undefined || rawPrefix === null || rawPrefix === "") return { ok: true, prefix: "/" };
  if (typeof rawPrefix !== "string") return { ok: false, reason: "Invalid urlPrefix" };
  const trimmed = rawPrefix.trim();
  if (!trimmed || trimmed === "/") return { ok: true, prefix: "/" };
  if (trimmed.includes("\0") || EXTERNAL_URL_RE.test(trimmed) || WINDOWS_ABS_RE.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, reason: `Unsafe urlPrefix rejected (${trimmed})` };
  }
  const slashed = trimmed.replace(/\\/g, "/");
  if (slashed.split("/").some((s) => s === "..")) {
    return { ok: false, reason: `Traversal in urlPrefix rejected (${trimmed})` };
  }
  if (slashed === "./" || slashed === ".") return { ok: true, prefix: "/" };
  const withLead = slashed.startsWith("/") ? slashed : `/${slashed}`;
  const clean = path.posix.normalize(withLead).replace(/\/+$/, "");
  if (!clean || clean === "/") return { ok: true, prefix: "/" };
  return { ok: true, prefix: clean };
}

function readSmallText(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_READ_BYTES) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch (_) {
    return null;
  }
}

function readSmallJson(absPath) {
  const txt = readSmallText(absPath);
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

function stripJsLikeComments(src) {
  return String(src || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function extractLiteralProp(cleanSrc, propName) {
  const re = new RegExp(`\\b${propName}\\s*:\\s*(?:'([^'\\r\\n]+)'|"([^"\\r\\n]+)")`);
  const m = cleanSrc.match(re);
  if (m) return { kind: "string", value: m[1] ?? m[2] ?? "" };

  const resolveRe = new RegExp(
    `\\b${propName}\\s*:\\s*path\\.(?:resolve|join)\\(\\s*__dirname\\s*,\\s*(?:'([^'\\r\\n]+)'|"([^"\\r\\n]+)")\\s*\\)`
  );
  const rm = cleanSrc.match(resolveRe);
  if (rm) return { kind: "string", value: rm[1] ?? rm[2] ?? "" };

  const urlRe = new RegExp(
    `\\b${propName}\\s*:\\s*(?:fileURLToPath\\(\\s*)?new\\s+URL\\(\\s*(?:'([^'\\r\\n]+)'|"([^"\\r\\n]+)")\\s*,\\s*import\\.meta\\.url\\s*\\)`
  );
  const um = cleanSrc.match(urlRe);
  if (um) return { kind: "string", value: um[1] ?? um[2] ?? "" };

  const boolFalseRe = new RegExp(`\\b${propName}\\s*:\\s*false\\b`);
  if (boolFalseRe.test(cleanSrc)) return { kind: "false" };
  return null;
}

function addEntryNormalized(workspaceRoot, rawEntry, baseRelDir, defaultSource, outRoots, rejectedRoots) {
  let rawFs = null;
  let rawUrlPrefix = "/";
  let rawScope = null;
  let source = defaultSource;
  let configFile = null;

  if (typeof rawEntry === "string") {
    rawFs = rawEntry;
  } else if (rawEntry && typeof rawEntry === "object") {
    rawFs = rawEntry.fsRoot ?? rawEntry.path ?? rawEntry.root ?? rawEntry.dir ?? rawEntry.directory ?? null;
    rawUrlPrefix = rawEntry.urlPrefix ?? rawEntry.base ?? rawEntry.mount ?? rawEntry.prefix ?? "/";
    rawScope = rawEntry.scopePrefix ?? rawEntry.scope ?? null;
    if (rawEntry.source) source = String(rawEntry.source);
    if (rawEntry.configFile) configFile = String(rawEntry.configFile);
  }

  const dirRes = validateWorkspaceSubdir(workspaceRoot, rawFs, baseRelDir);
  if (!dirRes.ok) {
    rejectedRoots.push({ raw: rawEntry, source, reason: dirRes.reason });
    return;
  }
  const pfxRes = normalizeUrlPrefix(rawUrlPrefix);
  if (!pfxRes.ok) {
    rejectedRoots.push({ raw: rawEntry, source, reason: pfxRes.reason });
    return;
  }

  let scopePrefix = dirRes.relPosix;
  if (typeof rawScope === "string") {
    const scopeRes = validateWorkspaceSubdir(workspaceRoot, rawScope, baseRelDir);
    if (!scopeRes.ok) {
      rejectedRoots.push({ raw: rawEntry, source, reason: `Invalid scopePrefix: ${scopeRes.reason}` });
      return;
    }
    scopePrefix = scopeRes.relPosix;
  } else if (baseRelDir) {
    const baseClean = baseRelDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (baseClean && (dirRes.relPosix === baseClean || dirRes.relPosix.startsWith(baseClean + "/"))) {
      scopePrefix = baseClean;
    }
  }

  const cleanPkgScope =
    typeof rawEntry === "object" && rawEntry && typeof rawEntry.packageScope === "string"
      ? rawEntry.packageScope.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : baseRelDir
      ? String(baseRelDir).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : "";
  const packageScope = cleanPkgScope && cleanPkgScope !== "." ? cleanPkgScope : null;

  outRoots.push({
    fsRoot: dirRes.relPosix,
    urlPrefix: pfxRes.prefix,
    scopePrefix,
    ...(packageScope ? { packageScope } : {}),
    source,
    ...(configFile ? { configFile } : {}),
    ...(rawEntry?.corroborated ? { corroborated: true } : {}),
  });
}

function exactRootRelativePath(raw) {
  const urlPath = String(raw || "").trim().split(/[?#]/, 1)[0];
  if (!/^\/[^/]/.test(urlPath) || /[%:\\\0]/.test(urlPath) || hasTemplateSyntax(urlPath)) return null;
  const segments = urlPath.slice(1).split("/");
  return segments.every((s) => s && s !== "." && s !== "..") ? segments.join("/") : null;
}

const MAX_CANDIDATES_PER_SITE = 8;

/**
 * Collect possible workspace links that no evidence confirms. They are ordinary
 * workspace edges with status "dynamic", so nothing downstream treats them as proven.
 */
function createCandidateEdges() {
  const buckets = new Map();
  return {
    add({ source, kind, targets, label, line, column, reason: why, ...extra }) {
      const all = Array.from(new Set(targets)).filter((t) => t && t !== source).sort();
      const reason = all.length > MAX_CANDIDATES_PER_SITE ? `${why} First ${MAX_CANDIDATES_PER_SITE} of ${all.length} targets shown.` : why;
      for (const target of all.slice(0, MAX_CANDIDATES_PER_SITE)) {
        const id = `ws:candidate:${kind}:${source}->${target}`;
        if (!buckets.has(id)) {
          buckets.set(id, {
            id, source, target, kind, status: "dynamic", candidate: true, candidateReason: reason,
            symbols: [], lines: [], sites: [], evidence: [], ...extra,
          });
        }
        const b = buckets.get(id);
        const site = { line: line || 1, column: column || 1 };
        if (!b.symbols.includes(label)) b.symbols.push(label);
        if (!b.lines.includes(site.line)) b.lines.push(site.line);
        if (!b.sites.some((s) => s.line === site.line && s.column === site.column)) b.sites.push(site);
        if (!b.evidence.includes(reason)) b.evidence.push(reason);
      }
    },
    // A confirmed edge of the same kind already shows the relationship.
    edges(confirmed = []) {
      const known = new Set(confirmed.filter((e) => e.status === "resolved").map((e) => `${e.kind}:${e.source}->${e.target}`));
      return Array.from(buckets.values())
        .filter((b) => !known.has(`${b.kind}:${b.source}->${b.target}`))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((b) => ({
          ...b,
          lines: b.lines.sort((x, y) => x - y),
          sites: b.sites.sort((x, y) => x.line - y.line || x.column - y.column),
          label: `possible: ${b.symbols.slice(0, 2).join(", ")}${b.symbols.length > 2 ? ` +${b.symbols.length - 2}` : ""}`,
          detail: b.evidence.join(" | "),
        }));
    },
  };
}

function corroborateNodeServedRoots(workspaceRoot, webGraph, jsGraph, configuredRoots) {
  const results = [];
  const files = [
    ...(webGraph?.files || []).filter((f) => f.language === "css"),
    ...(jsGraph?.files || []),
  ];
  const roots = new Map();
  for (const read of jsGraph?.staticReadRoots || []) {
    const validated = validateWorkspaceSubdir(workspaceRoot, read.path);
    if (validated.ok) roots.set(validated.relPosix, read);
    if (roots.size > 32) return [];
  }
  for (const [dir, read] of roots) {
    if (!dir || (configuredRoots || []).some((r) =>
      (!r.packageScope || isFileInsideDir(dir, r.packageScope)) &&
      (r.urlPrefix === "/" || isFileInsideDir(dir, r.scopePrefix) || isFileInsideDir(dir, r.fsRoot)))) continue;
    let intersection = null;
    const seen = new Set();
    for (const page of webGraph?.files || []) {
      if (page.language !== "html" || !isFileInsideDir(page.id, dir)) continue;
      for (const item of page.webMeta?.resourceCoverage?.items || []) {
        if (seen.size >= 64 || !["stylesheet", "script"].includes(item.kind)) continue;
        const suffix = exactRootRelativePath(item.rawTarget);
        if (!suffix || seen.has(suffix) || !suffix.includes("/")) continue;
        const candidates = new Set();
        for (const file of files) {
          if (file.id === suffix) candidates.add("");
          else if (file.id.endsWith("/" + suffix)) candidates.add(file.id.slice(0, -(suffix.length + 1)));
        }
        if (candidates.size === 0) continue;
        seen.add(suffix);
        intersection = intersection === null ? candidates :
          new Set([...intersection].filter((candidate) => candidates.has(candidate)));
      }
    }
    if (seen.size >= 2 && intersection?.size === 1 && intersection.has(dir)) {
      results.push({ path: dir, packageScope: dir, urlPrefix: "/", source: `node-static-read:${read.file}`, corroborated: true });
    }
  }
  return results;
}

function findConfigFiles(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const found = [];
  if (!isSafeWorkspaceDirectory(root, "")) return found;

  const targetNames = new Set([
    ".circuitlens.json",
    "circuitlens.config.json",
    "package.json",
    "firebase.json",
    "netlify.toml",
    "vite.config.js",
    "vite.config.mjs",
    "vite.config.cjs",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.cts",
  ]);

  const queue = [{ abs: root, rel: "" }];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_SCAN_DIRS) {
    const cur = queue.shift();
    visited += 1;
    let entries;
    try {
      entries = fs.readdirSync(cur.abs, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!isIgnoredDirName(ent.name)) {
          queue.push({
            abs: path.join(cur.abs, ent.name),
            rel: cur.rel ? `${cur.rel}/${ent.name}` : ent.name,
          });
        }
        continue;
      }
      if (ent.isFile() && targetNames.has(ent.name)) {
        found.push({
          abs: path.join(cur.abs, ent.name),
          rel: cur.rel ? `${cur.rel}/${ent.name}` : ent.name,
          dirRel: cur.rel,
          name: ent.name,
        });
      }
    }
  }
  return found;
}

/**
 * Discover and validate nested served roots from explicit workspace-relative configuration
 * and verified static serving config files without executing any project code.
 */
function discoverServedRoots(workspaceRoot, options = {}) {
  const root = path.resolve(workspaceRoot);
  const roots = [];
  const rejectedRoots = [];

  // 1. Explicit options.webRoots or VS Code circuitlens.webRoots setting
  let configuredRoots = Array.isArray(options.webRoots) ? options.webRoots : null;
  if (!configuredRoots && options.vscode?.workspace?.getConfiguration) {
    try {
      const cfg = options.vscode.workspace.getConfiguration("circuitlens");
      const val = cfg?.get?.("webRoots");
      if (Array.isArray(val)) configuredRoots = val;
    } catch (_) {}
  }
  if (configuredRoots) {
    for (const item of configuredRoots) {
      addEntryNormalized(root, item, "", "config:circuitlens.webRoots", roots, rejectedRoots);
    }
  }

  // 2. Scan safe workspace config files
  const cfgFiles = findConfigFiles(root);
  for (const cf of cfgFiles) {
    if (cf.name === ".circuitlens.json" || cf.name === "circuitlens.config.json") {
      const data = readSmallJson(cf.abs);
      const list = Array.isArray(data?.webRoots)
        ? data.webRoots
        : Array.isArray(data?.servedRoots)
        ? data.servedRoots
        : [];
      for (const item of list) {
        addEntryNormalized(root, item, cf.dirRel, `config:${cf.rel}`, roots, rejectedRoots);
      }
    } else if (cf.name === "package.json") {
      const pkg = readSmallJson(cf.abs);
      const list = Array.isArray(pkg?.circuitlens?.webRoots)
        ? pkg.circuitlens.webRoots
        : Array.isArray(pkg?.circuitlens?.servedRoots)
        ? pkg.circuitlens.servedRoots
        : [];
      for (const item of list) {
        addEntryNormalized(root, item, cf.dirRel, `package.json:${cf.rel}`, roots, rejectedRoots);
      }
    } else if (cf.name === "firebase.json") {
      const fb = readSmallJson(cf.abs);
      const hostings = Array.isArray(fb?.hosting) ? fb.hosting : fb?.hosting ? [fb.hosting] : [];
      for (const h of hostings) {
        if (typeof h?.public === "string") {
          const pubRes = validateWorkspaceSubdir(root, h.public, cf.dirRel);
          if (pubRes.ok) {
            addEntryNormalized(
              root,
              { path: pubRes.relPosix || ".", urlPrefix: "/", scopePrefix: cf.dirRel || ".", ...(cf.dirRel ? { packageScope: cf.dirRel } : {}), configFile: cf.rel },
              "",
              `firebase:${cf.rel}`,
              roots,
              rejectedRoots
            );
          } else {
            rejectedRoots.push({ raw: h.public, source: `firebase:${cf.rel}`, reason: pubRes.reason });
          }
        }
      }
    } else if (cf.name === "netlify.toml") {
      const txt = readSmallText(cf.abs);
      if (txt) {
        const clean = txt.replace(/#.*$/gm, "");
        const m = clean.match(/\bpublish\s*=\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")/);
        if (m) {
          const pub = m[1] ?? m[2] ?? "";
          const pubRes = validateWorkspaceSubdir(root, pub, cf.dirRel);
          if (pubRes.ok) {
            addEntryNormalized(
              root,
              { path: pubRes.relPosix || ".", urlPrefix: "/", scopePrefix: cf.dirRel || ".", ...(cf.dirRel ? { packageScope: cf.dirRel } : {}), configFile: cf.rel },
              "",
              `netlify:${cf.rel}`,
              roots,
              rejectedRoots
            );
          } else {
            rejectedRoots.push({ raw: pub, source: `netlify:${cf.rel}`, reason: pubRes.reason });
          }
        }
      }
    } else if (cf.name.startsWith("vite.config.")) {
      const txt = readSmallText(cf.abs);
      if (txt) {
        const clean = stripJsLikeComments(txt);
        const rootProp = extractLiteralProp(clean, "root");
        const pubProp = extractLiteralProp(clean, "publicDir");
        const baseProp = extractLiteralProp(clean, "base");

        let urlPrefix = "/";
        if (baseProp?.kind === "string") {
          const pRes = normalizeUrlPrefix(baseProp.value);
          if (pRes.ok) urlPrefix = pRes.prefix;
          else rejectedRoots.push({ raw: baseProp.value, source: `vite:${cf.rel}`, reason: pRes.reason });
        }

        let viteFsRoot = cf.dirRel || ".";
        let rootValid = true;
        if (rootProp?.kind === "string") {
          const vr = validateWorkspaceSubdir(root, rootProp.value, cf.dirRel);
          if (vr.ok) {
            viteFsRoot = vr.relPosix || ".";
          } else {
            rootValid = false;
            rejectedRoots.push({ raw: rootProp.value, source: `vite:${cf.rel}`, reason: vr.reason });
          }
        }

        if (rootValid && (rootProp || pubProp || baseProp)) {
          addEntryNormalized(
            root,
            { path: viteFsRoot, urlPrefix, scopePrefix: cf.dirRel || ".", ...(cf.dirRel ? { packageScope: cf.dirRel } : {}), configFile: cf.rel },
            "",
            `vite:${cf.rel}`,
            roots,
            rejectedRoots
          );
        }

        if (pubProp?.kind === "string") {
          const pubBase = viteFsRoot === "." ? "" : viteFsRoot;
          const pubRes = validateWorkspaceSubdir(root, pubProp.value, pubBase);
          if (pubRes.ok) {
            addEntryNormalized(
              root,
              { path: pubRes.relPosix || ".", urlPrefix, scopePrefix: cf.dirRel || ".", ...(cf.dirRel ? { packageScope: cf.dirRel } : {}), configFile: cf.rel },
              "",
              `vite-public:${cf.rel}`,
              roots,
              rejectedRoots
            );
          } else {
            rejectedRoots.push({ raw: pubProp.value, source: `vite-public:${cf.rel}`, reason: pubRes.reason });
          }
        } else if (pubProp?.kind !== "false" && rootValid) {
          const defaultPub = viteFsRoot === "." ? "public" : `${viteFsRoot}/public`;
          if (isSafeWorkspaceDirectory(root, defaultPub)) {
            addEntryNormalized(
              root,
              { path: defaultPub, urlPrefix, scopePrefix: cf.dirRel || ".", ...(cf.dirRel ? { packageScope: cf.dirRel } : {}), configFile: cf.rel },
              "",
              `vite-public:${cf.rel}`,
              roots,
              rejectedRoots
            );
          }
        }
      }
    }
  }

  // 3. Extra verified serving mounts (e.g., from enabled Python/Node analyzers)
  if (Array.isArray(options.extraServedRoots)) {
    for (const item of options.extraServedRoots) {
      addEntryNormalized(root, item, "", item?.source || "verified-server", roots, rejectedRoots);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const r of roots) {
    const k = `${r.fsRoot}|${r.urlPrefix}|${r.scopePrefix}|${r.packageScope || ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(r);
  }
  deduped.sort(
    (a, b) =>
      b.fsRoot.length - a.fsRoot.length ||
      b.urlPrefix.length - a.urlPrefix.length ||
      a.fsRoot.localeCompare(b.fsRoot) ||
      a.urlPrefix.localeCompare(b.urlPrefix)
  );

  return { roots: deduped, rejectedRoots };
}

function isFileInsideDir(fileRel, dirRel) {
  if (!dirRel) return true;
  return fileRel === dirRel || fileRel.startsWith(dirRel + "/");
}

/**
 * Resolve a web reference (relative or root-relative) against scanned workspace files
 * with optional nested served-root context. Rejects traversal, out-of-workspace,
 * remote/nonlocal, template expressions, and ambiguous multi-root matches.
 */
function resolveWebPathWithRoots(fromFileRel, rawTarget, targetFileSet, lowerTargetMap, servedRootContext = null, options = {}) {
  const raw = String(rawTarget || "").trim();
  if (!raw || raw.startsWith("#")) {
    return {
      status: "anchor",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: raw.startsWith("#") ? raw : "",
      detail: raw ? `Same-document anchor (${raw})` : "Empty target",
    };
  }
  if (hasTemplateSyntax(raw)) {
    return {
      status: "dynamic",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: "",
      detail: `Dynamic template reference (${raw}) — target depends on runtime rendering`,
    };
  }
  if (EXTERNAL_URL_RE.test(raw)) {
    return {
      status: "external",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: "",
      detail: `External resource (${raw}) — not fetched or scanned`,
    };
  }
  if (WINDOWS_ABS_RE.test(raw)) {
    return {
      status: "unresolved",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: "",
      escapedWorkspace: true,
      detail: `Absolute filesystem path '${raw}' rejected`,
    };
  }

  const hashIdx = raw.indexOf("#");
  const qIdx = raw.indexOf("?");
  const cutIdx = hashIdx === -1 ? qIdx : qIdx === -1 ? hashIdx : Math.min(hashIdx, qIdx);
  const pathPart = (cutIdx === -1 ? raw : raw.slice(0, cutIdx)).replace(/\\/g, "/");
  const queryOrFragment = cutIdx === -1 ? "" : raw.slice(cutIdx);

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch (_) {}
  decoded = decoded.replace(/\\/g, "/");

  if (decoded.includes("\0") || WINDOWS_ABS_RE.test(decoded)) {
    return {
      status: "unresolved",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      escapedWorkspace: true,
      detail: `Unsafe path '${raw}' rejected`,
    };
  }

  if (!decoded) {
    return {
      status: "anchor",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      detail: `Same-document query/fragment (${raw})`,
    };
  }

  const lookupTarget = (candidatePath) => {
    const clean = path.posix.normalize(String(candidatePath || "").replace(/^\/+/, ""));
    if (!clean || clean === ".." || clean.startsWith("../") || path.posix.isAbsolute(clean)) return null;
    if (typeof options.customMatch === "function") {
      return options.customMatch(clean);
    }
    const candidates = clean === "." ? ["index.html", "index.htm"] : [clean];
    if (options.allowDirectoryIndex && clean !== "." && !path.posix.extname(clean)) {
      candidates.push(`${clean}/index.html`, `${clean}/index.htm`);
    }
    for (const c of candidates) {
      if (targetFileSet.has(c)) return c;
      const lower = lowerTargetMap?.get(c.toLowerCase());
      if (lower) return lower;
    }
    return null;
  };

  const normFrom = String(fromFileRel || "").replace(/\\/g, "/");
  const allRoots = Array.isArray(servedRootContext?.roots) ? servedRootContext.roots : [];
  const exactPath = exactRootRelativePath(raw);
  const configuredPrefix = exactPath && allRoots.some((r) => !r.corroborated && r.urlPrefix !== "/" &&
    (!r.packageScope || isFileInsideDir(normFrom, r.packageScope)) &&
    isFileInsideDir(`/${exactPath}`, r.urlPrefix));
  const servedRoots = allRoots.filter((r) => !r.corroborated || (exactPath && !configuredPrefix));
  const fsOwnersAll = servedRoots.filter((r) => isFileInsideDir(normFrom, r.fsRoot));
  const maxFsLen = fsOwnersAll.reduce((m, r) => Math.max(m, r.fsRoot.length), -1);
  const tightestFsOwners = fsOwnersAll.filter((r) => r.fsRoot.length === maxFsLen && (r.fsRoot.length > 0 || servedRoots.some((x) => x.fsRoot === "")));

  const scopeOwnersAll = servedRoots.filter((r) => r.scopePrefix && isFileInsideDir(normFrom, r.scopePrefix));
  const maxScopeLen = scopeOwnersAll.reduce((m, r) => Math.max(m, r.scopePrefix.length), -1);
  const tightestScopeOwners = scopeOwnersAll.filter((r) => r.scopePrefix.length === maxScopeLen);

  // 1. Relative reference (not starting with `/`)
  if (!decoded.startsWith("/")) {
    const dir = path.posix.dirname(normFrom);
    const candidate = path.posix.normalize(dir === "." ? decoded : path.posix.join(dir, decoded));
    if (!candidate || candidate === "." || candidate === ".." || candidate.startsWith("../") || path.posix.isAbsolute(candidate)) {
      return {
        status: "unresolved",
        targetFile: null,
        rawTarget: raw,
        queryOrFragment,
        escapedWorkspace: true,
        detail: `Path '${raw}' escapes workspace root — blocked`,
      };
    }

    if (options.enforceServedRootContainment !== false && tightestFsOwners.length > 0) {
      const nonRootOwners = tightestFsOwners.filter((r) => r.fsRoot !== "");
      if (nonRootOwners.length > 0) {
        const insideAnyOwner = nonRootOwners.some((r) => isFileInsideDir(candidate, r.fsRoot));
        if (!insideAnyOwner) {
          return {
            status: "unresolved",
            targetFile: null,
            rawTarget: raw,
            queryOrFragment,
            escapedServedRoot: true,
            detail: `Path '${raw}' escapes served root '${nonRootOwners[0].fsRoot}' — blocked`,
          };
        }
      }
    }

    const hit = lookupTarget(candidate);
    if (hit) {
      return {
        status: "resolved",
        targetFile: hit,
        rawTarget: raw,
        queryOrFragment,
        detail: `Links to ${hit}${queryOrFragment ? ` (${queryOrFragment})` : ""}`,
      };
    }
    return {
      status: "unresolved",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      detail: `Local target '${candidate}' not found in scanned workspace files`,
    };
  }

  // 2. Root-relative reference (`/foo/bar`)
  const strippedLead = decoded.replace(/^\/+/, "");
  const normRootPath = strippedLead ? path.posix.normalize(strippedLead) : ".";
  if (normRootPath === ".." || normRootPath.startsWith("../") || path.posix.isAbsolute(normRootPath)) {
    return {
      status: "unresolved",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      escapedWorkspace: true,
      detail: `Root-relative path '${raw}' contains escaping traversal — blocked`,
    };
  }

  const tryRoots = (rootList) => {
    const matchedFiles = new Map(); // targetFile -> rootEntry
    for (const r of rootList) {
      let subPath = normRootPath;
      if (r.urlPrefix && r.urlPrefix !== "/") {
        const normalizedReq = normRootPath === "." ? "/" : `/${normRootPath}`;
        if (normalizedReq !== r.urlPrefix && !normalizedReq.startsWith(r.urlPrefix + "/")) {
          continue;
        }
        const remainder = normalizedReq.slice(r.urlPrefix.length).replace(/^\/+/, "");
        subPath = remainder || ".";
      }
      const joined = subPath === "."
        ? (r.fsRoot || ".")
        : (r.fsRoot ? path.posix.join(r.fsRoot, subPath) : subPath);
      const hit = lookupTarget(joined);
      if (hit && (!r.corroborated || hit === joined) && !matchedFiles.has(hit)) {
        matchedFiles.set(hit, r);
      }
    }
    return matchedFiles;
  };

  if (servedRoots.length > 0) {
    const isRootVisibleToFrom = (r) => !r.packageScope || isFileInsideDir(normFrom, r.packageScope);

    // Prefer tightest owning served root(s) + sibling roots sharing the same scopePrefix (e.g. Vite root + publicDir)
    let scopedPool = [];
    if (tightestFsOwners.length > 0) {
      const ownerScopes = new Set(tightestFsOwners.map((r) => r.scopePrefix).filter(Boolean));
      scopedPool = servedRoots.filter(
        (r) => isRootVisibleToFrom(r) && (tightestFsOwners.includes(r) || (r.scopePrefix && ownerScopes.has(r.scopePrefix)))
      );
    } else if (tightestScopeOwners.length > 0) {
      scopedPool = tightestScopeOwners.filter(isRootVisibleToFrom);
    }

    if (scopedPool.length > 0) {
      const scopedHits = tryRoots(scopedPool);
      if (scopedHits.size === 1) {
        const [hit, usedRoot] = scopedHits.entries().next().value;
        return {
          status: "resolved",
          targetFile: hit,
          rawTarget: raw,
          queryOrFragment,
          servedRoot: usedRoot.fsRoot || ".",
          urlPrefix: usedRoot.urlPrefix,
          detail: `Links to ${hit} via served root '${usedRoot.fsRoot || "."}'${queryOrFragment ? ` (${queryOrFragment})` : ""}`,
        };
      }
      if (scopedHits.size > 1) {
        const candidates = Array.from(scopedHits.keys()).sort();
        return {
          status: "unresolved",
          targetFile: null,
          rawTarget: raw,
          queryOrFragment,
          ambiguous: true,
          candidates,
          detail: `Ambiguous root-relative path '${raw}' matches multiple targets in scope: ${candidates.join(", ")}`,
        };
      }
      // Also allow explicit workspace-global mount-prefixed roots (urlPrefix !== "/") when referenced by prefix from another app,
      // but never cross sibling project scope via unrelated package-local prefixed mounts.
      const prefixedRoots = servedRoots.filter(
        (r) => r.urlPrefix && r.urlPrefix !== "/" && !scopedPool.includes(r) && isRootVisibleToFrom(r)
      );
      if (prefixedRoots.length > 0) {
        const pfxHits = tryRoots(prefixedRoots);
        if (pfxHits.size === 1) {
          const [hit, usedRoot] = pfxHits.entries().next().value;
          return {
            status: "resolved",
            targetFile: hit,
            rawTarget: raw,
            queryOrFragment,
            servedRoot: usedRoot.fsRoot || ".",
            urlPrefix: usedRoot.urlPrefix,
            detail: `Links to ${hit} via mounted root '${usedRoot.urlPrefix}' -> '${usedRoot.fsRoot || "."}'`,
          };
        }
        if (pfxHits.size > 1) {
          const candidates = Array.from(pfxHits.keys()).sort();
          return {
            status: "unresolved",
            targetFile: null,
            rawTarget: raw,
            queryOrFragment,
            ambiguous: true,
            candidates,
            detail: `Ambiguous mounted path '${raw}' matches multiple targets: ${candidates.join(", ")}`,
          };
        }
      }
      return {
        status: "unresolved",
        targetFile: null,
        rawTarget: raw,
        queryOrFragment,
        detail: `Local target '${raw}' not found under owning served root`,
      };
    }

    // Outside any configured nested root: check visible workspace-global roots (plus workspace root fallback ONLY if unambiguous)
    const allHits = tryRoots(servedRoots.filter(isRootVisibleToFrom));
    if (allHits.size === 1) {
      const [hit, usedRoot] = allHits.entries().next().value;
      return {
        status: "resolved",
        targetFile: hit,
        rawTarget: raw,
        queryOrFragment,
        servedRoot: usedRoot.fsRoot || ".",
        urlPrefix: usedRoot.urlPrefix,
        detail: `Links to ${hit} via served root '${usedRoot.fsRoot || "."}'`,
      };
    }
    if (allHits.size > 1) {
      const candidates = Array.from(allHits.keys()).sort();
      return {
        status: "unresolved",
        targetFile: null,
        rawTarget: raw,
        queryOrFragment,
        ambiguous: true,
        candidates,
        detail: `Ambiguous root-relative path '${raw}' matches multiple served roots: ${candidates.join(", ")}`,
      };
    }
  }

  // Fallback: workspace root (only when no nested root owns `fromFileRel` and no ambiguity)
  const wsHit = lookupTarget(normRootPath);
  if (wsHit) {
    return {
      status: "resolved",
      targetFile: wsHit,
      rawTarget: raw,
      queryOrFragment,
      detail: `Links to ${wsHit}${queryOrFragment ? ` (${queryOrFragment})` : ""}`,
    };
  }
  return {
    status: "unresolved",
    targetFile: null,
    rawTarget: raw,
    queryOrFragment,
    detail: `Local target '${normRootPath}' not found in scanned workspace files`,
  };
}

module.exports = {
  corroborateNodeServedRoots,
  createCandidateEdges,
  discoverServedRoots,
  exactRootRelativePath,
  isFileInsideDir,
  isSafeWorkspaceDirectory,
  normalizeUrlPrefix,
  resolveWebPathWithRoots,
  validateWorkspaceSubdir,
};
