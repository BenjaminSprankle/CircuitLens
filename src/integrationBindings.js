const fs = require("fs");
const path = require("path");
const { isSafeWorkspaceRegularFile, isIgnoredDirName } = require("./languageRouter");
const { stripCppComments } = require("./crossLangBindings");
const { createCandidateEdges, isSafeWorkspaceDirectory, validateWorkspaceSubdir } = require("./webRootResolver");

const MAX_CONFIG_READ_BYTES = 256 * 1024;
const MAX_SCAN_DIRS = 2000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const INTEGRATION_KINDS = new Set(["http_endpoint", "sse_stream", "subprocess", "native_lib"]);

function readSafeSmallText(absPath, rootDir) {
  try {
    const resolved = path.resolve(absPath);
    const root = path.resolve(rootDir);
    const rel = path.relative(root, resolved);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_READ_BYTES) return null;
    return fs.readFileSync(resolved, "utf8");
  } catch (_) {
    return null;
  }
}

function normalizeRoutePath(rawPath) {
  const s = String(rawPath || "").trim().split(/[?#]/)[0];
  if (!s) return "/";
  const withLead = s.startsWith("/") ? s : `/${s}`;
  if (withLead.length > 1 && withLead.endsWith("/")) return withLead.slice(0, -1);
  return withLead;
}

function normalizeLibKey(rawName) {
  let clean = path.posix.basename(String(rawName || "").replace(/\\/g, "/").trim());
  clean = clean.replace(/\.(?:so|dll|dylib|pyd|node)(?:\.\d+)*$/i, "");
  if (clean.startsWith("lib") && clean.length > 3) clean = clean.slice(3);
  return clean.toLowerCase();
}

function isFileInsideScope(fileRel, scopePrefix) {
  if (!scopePrefix || scopePrefix === "." || scopePrefix === "") return true;
  const f = String(fileRel || "").replace(/\\/g, "/");
  const s = String(scopePrefix || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return f === s || f.startsWith(s + "/");
}

function canonicalRouteTemplate(rawPath) {
  return normalizeRoutePath(rawPath).replace(/\/\{[^/]+\}(?=\/|$)/g, "/{*}");
}

// Compare a request path with a route segment by segment. Only a route parameter accepts another value.
function routeAccepts(requestPath, routePath) {
  const isParam = (seg) => /^(?:\{[^/]+\}|:[A-Za-z_]\w*)$/.test(seg);
  const req = requestPath.split("/");
  const route = routePath.split("/");
  return req.length === route.length &&
    route.every((seg, i) => (isParam(seg) ? req[i] !== "" : seg === req[i] && !isParam(req[i])));
}

function hostsCompatible(hostA, hostB) {
  const a = String(hostA || "").trim().toLowerCase();
  const b = String(hostB || "").trim().toLowerCase();
  if (!a || !b) return true;
  if (a === b) return true;
  if (LOCAL_HOSTS.has(a) && LOCAL_HOSTS.has(b)) return true;
  return false;
}

function readSafeJsonConfigSection(workspaceRoot, configRel, sectionKey) {
  if (!isSafeWorkspaceRegularFile(workspaceRoot, configRel)) return { exists: false, valid: true, section: null };
  const txt = readSafeSmallText(path.join(workspaceRoot, configRel), workspaceRoot);
  if (txt === null) return { exists: false, valid: true, section: null };
  try {
    const parsed = JSON.parse(txt);
    if (!parsed || typeof parsed !== "object") return { exists: true, valid: false, section: null };
    const keys = Array.isArray(sectionKey) ? sectionKey : [sectionKey];
    const sec = keys.reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : null, parsed);
    return { exists: true, valid: true, section: sec && typeof sec === "object" ? sec : {} };
  } catch (_) {
    return { exists: true, valid: false, section: null };
  }
}

function parseLocalHttpUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || /\{\{|\{%|\$\{|%s|<[^>]+>/.test(s)) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      if (!LOCAL_HOSTS.has(host)) return null;
      const scheme = u.protocol.replace(":", "").toLowerCase();
      const port = u.port ? Number(u.port) : scheme === "https" ? 443 : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return {
        isAbsolute: true,
        scheme,
        host,
        port,
        routePath: normalizeRoutePath(u.pathname || "/"),
      };
    } catch (_) {
      return null;
    }
  }
  if (s.startsWith("/") && !s.startsWith("//")) {
    return {
      isAbsolute: false,
      scheme: null,
      host: null,
      port: null,
      routePath: normalizeRoutePath(s),
    };
  }
  return null;
}

function stripJsComments(src) {
  return String(src || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function extractBalancedBracesSlice(src, openIdx) {
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

function parseProxyTargetRule(scopePrefix, rawKey, rawTargetExpr, bodyText, sourceRel) {
  const cleanKey = String(rawKey || "").trim();
  if (!cleanKey) return null;

  let pathPrefix = null;
  let patternRe = null;
  let specificity = 0;

  if (cleanKey.startsWith("/")) {
    pathPrefix = cleanKey.length > 1 ? cleanKey.replace(/\/+$/, "") : "/";
    specificity = pathPrefix === "/" ? 1 : pathPrefix.length;
  } else if (cleanKey.startsWith("^/")) {
    try {
      patternRe = new RegExp(cleanKey);
      // Extract static literal prefix segment length for specificity ranking
      const litPrefix = cleanKey.slice(1).match(/^\/[A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]*)*/);
      pathPrefix = litPrefix ? litPrefix[0].replace(/\/+$/, "") || "/" : "/";
      specificity = cleanKey.length;
    } catch (_) {
      return null;
    }
  } else {
    return null;
  }

  let status = "dynamic";
  let host = null;
  let port = null;

  if (rawTargetExpr) {
    const tClean = String(rawTargetExpr || "").trim();
    const parsed = parseLocalHttpUrl(tClean);
    if (parsed?.isAbsolute) {
      status = "local";
      host = parsed.host;
      port = parsed.port;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(tClean)) {
      status = "remote";
    }
  }

  const body = String(bodyText || "");
  if (body) {
    if (/\brewrite\s*:/.test(body)) {
      status = "rewrite";
    } else if (/\b(?:redirect|res\.redirect)\b/.test(body)) {
      status = "redirect";
    } else if (/\b(?:bypass|configure|router)\s*:/.test(body)) {
      status = "dynamic";
    }
  }

  const canLinkLocally = status === "local" && Boolean(host) && Number.isInteger(port);
  return {
    scopePrefix,
    pathPrefix,
    patternRe,
    specificity,
    status,
    host,
    port,
    canLinkLocally,
    source: `vite.proxy:${sourceRel}`,
  };
}

function parseViteProxyEntries(inner, scopePrefix, sourceRel) {
  const out = [];
  let i = 0;
  const n = inner.length;
  const skipWs = () => {
    while (i < n && /[\s,]/.test(inner[i])) i += 1;
  };
  const readQuoted = () => {
    const q = inner[i];
    if (q !== "'" && q !== '"' && q !== "`") return null;
    i += 1;
    let val = "";
    while (i < n) {
      const ch = inner[i];
      if (ch === "\\") {
        val += inner[i + 1] || "";
        i += 2;
        continue;
      }
      if (ch === q) {
        i += 1;
        return val;
      }
      val += ch;
      i += 1;
    }
    return null;
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    let key = null;
    if (inner[i] === "'" || inner[i] === '"' || inner[i] === "`") {
      key = readQuoted();
    } else if (/[A-Za-z_$]/.test(inner[i])) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(inner[i])) i += 1;
      key = inner.slice(start, i);
    } else {
      i += 1;
      continue;
    }
    skipWs();
    if (inner[i] !== ":") continue;
    i += 1;
    while (i < n && /\s/.test(inner[i])) i += 1;

    if (inner[i] === "'" || inner[i] === '"' || inner[i] === "`") {
      const val = readQuoted();
      if (key) {
        const rule = parseProxyTargetRule(scopePrefix, key, val, "", sourceRel);
        if (rule) out.push(rule);
      }
    } else if (inner[i] === "{") {
      const body = extractBalancedBracesSlice(inner, i);
      i += (body !== null ? body.length + 2 : 1);
      if (key && body !== null) {
        const tm = body.match(/\btarget\s*:\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|`([^`\r\n]+)`)/);
        const targetVal = tm ? (tm[1] ?? tm[2] ?? tm[3] ?? "") : null;
        const rule = parseProxyTargetRule(scopePrefix, key, targetVal, body, sourceRel);
        if (rule) out.push(rule);
      }
    } else {
      // Dynamic value expression e.g. variable or function
      const start = i;
      let paren = 0;
      while (i < n) {
        const ch = inner[i];
        if (ch === "(") paren += 1;
        else if (ch === ")" && paren > 0) paren -= 1;
        else if (ch === "," && paren === 0) break;
        i += 1;
      }
      const rawExpr = inner.slice(start, i).trim();
      if (key) {
        const rule = parseProxyTargetRule(scopePrefix, key, rawExpr.includes("http") ? null : "", "", sourceRel);
        if (rule) out.push(rule);
      }
    }
  }
  return out;
}

function scanWorkspaceIntegrationConfigs(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const proxies = []; // { scopePrefix, pathPrefix, patternRe, specificity, status, host, port, canLinkLocally, source }
  const javaPorts = []; // { dirRel, port, source }
  const buildManifests = []; // { type, dirRel, rel, abs }

  if (!isSafeWorkspaceDirectory(root, "")) {
    return { proxies, javaPorts, buildManifests };
  }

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
      const relPath = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!isIgnoredDirName(ent.name)) {
          queue.push({ abs: path.join(cur.abs, ent.name), rel: relPath });
        }
        continue;
      }
      if (!ent.isFile()) continue;

      if (ent.name === "package.json") {
        const txt = readSafeSmallText(path.join(cur.abs, ent.name), root);
        if (txt) {
          try {
            const pkg = JSON.parse(txt);
            if (typeof pkg?.proxy === "string") {
              const parsed = parseLocalHttpUrl(pkg.proxy);
              if (parsed?.isAbsolute) {
                proxies.push({
                  scopePrefix: cur.rel || ".",
                  pathPrefix: "/",
                  patternRe: null,
                  specificity: 1,
                  status: "local",
                  host: parsed.host,
                  port: parsed.port,
                  canLinkLocally: true,
                  source: `package.json:${relPath}`,
                });
              } else if (pkg.proxy.trim()) {
                proxies.push({
                  scopePrefix: cur.rel || ".",
                  pathPrefix: "/",
                  patternRe: null,
                  specificity: 1,
                  status: /^https?:\/\//i.test(pkg.proxy.trim()) ? "remote" : "dynamic",
                  host: null,
                  port: null,
                  canLinkLocally: false,
                  source: `package.json:${relPath}`,
                });
              }
            }
          } catch (_) {}
        }
      } else if (ent.name.startsWith("vite.config.")) {
        const txt = readSafeSmallText(path.join(cur.abs, ent.name), root);
        if (txt) {
          const clean = stripJsComments(txt);
          const mProxy = clean.match(/\bproxy\s*:\s*\{/);
          if (mProxy) {
            const braceIdx = clean.indexOf("{", mProxy.index);
            const inner = extractBalancedBracesSlice(clean, braceIdx);
            if (inner) {
              proxies.push(...parseViteProxyEntries(inner, cur.rel || ".", relPath));
            }
          }
        }
      } else if (ent.name === "application.properties" || ent.name === "application.yml" || ent.name === "application.yaml") {
        const txt = readSafeSmallText(path.join(cur.abs, ent.name), root);
        if (txt) {
          const clean = txt.replace(/#.*$/gm, "");
          const pm = ent.name.endsWith(".properties")
            ? clean.match(/^\s*server\.port\s*=\s*(\d{2,5})\b/m)
            : clean.match(/^\s*port\s*:\s*(\d{2,5})\b/m);
          if (pm) {
            const pnum = Number(pm[1]);
            if (Number.isInteger(pnum) && pnum >= 1 && pnum <= 65535) {
              javaPorts.push({ dirRel: cur.rel, port: pnum, source: relPath });
            }
          }
        }
      } else if (
        ent.name === "CMakeLists.txt" ||
        ent.name === "setup.py" ||
        ent.name === "pyproject.toml" ||
        ent.name === "meson.build" ||
        ent.name === "binding.gyp"
      ) {
        buildManifests.push({ name: ent.name, dirRel: cur.rel, rel: relPath, abs: path.join(cur.abs, ent.name) });
      }
    }
  }

  return { proxies, javaPorts, buildManifests };
}

function parseBuildTargets(workspaceRoot, buildManifests, activeCppFiles) {
  const root = path.resolve(workspaceRoot);
  const cppSet = new Set(activeCppFiles);
  const cppLower = new Map(activeCppFiles.map((f) => [f.toLowerCase(), f]));
  const targets = []; // { targetName, libKeys: Set, sourceFiles: string[], manifestRel, kind }

  const resolveCppSrc = (dirRel, rawToken) => {
    const clean = String(rawToken || "").replace(/['",]/g, "").trim();
    if (!clean || clean.includes("$") || clean.includes("*")) return null;
    const vr = validateWorkspaceSubdir(root, clean, dirRel);
    // validateWorkspaceSubdir checks directory; we want regular file inside workspace!
    const cleanSlash = clean.replace(/\\/g, "/");
    if (cleanSlash.startsWith("/") || /^[a-zA-Z]:/.test(cleanSlash) || cleanSlash.includes("\0")) return null;
    const joined = dirRel ? path.posix.normalize(path.posix.join(dirRel, cleanSlash)) : path.posix.normalize(cleanSlash);
    if (!joined || joined === ".." || joined.startsWith("../")) return null;
    if (cppSet.has(joined)) return joined;
    const low = cppLower.get(joined.toLowerCase());
    if (low) return low;
    void vr;
    return null;
  };

  for (const mf of buildManifests) {
    const txt = readSafeSmallText(mf.abs, root);
    if (!txt) continue;

    if (mf.name === "CMakeLists.txt") {
      const clean = txt.replace(/#.*$/gm, " ");
      const outputAliases = new Map();
      const propRe = /set_target_properties\s*\(\s*([A-Za-z0-9_.-]+)\s+PROPERTIES[\s\S]*?\bOUTPUT_NAME\s+["']?([A-Za-z0-9_.-]+)["']?/gi;
      let pm;
      while ((pm = propRe.exec(clean)) !== null) {
        outputAliases.set(pm[1], pm[2]);
      }

      const libRe = /(add_library|pybind11_add_module)\s*\(([\s\S]*?)\)/gi;
      let lm;
      while ((lm = libRe.exec(clean)) !== null) {
        const fn = lm[1].toLowerCase();
        const tokens = lm[2]
          .split(/\s+/)
          .map((x) => x.replace(/^["']|["']$/g, "").trim())
          .filter(Boolean);
        if (tokens.length < 2) continue;
        const targetName = tokens[0];
        let isShared = fn === "pybind11_add_module";
        const srcs = [];
        for (let i = 1; i < tokens.length; i += 1) {
          const tk = tokens[i];
          if (tk.toUpperCase() === "SHARED" || tk.toUpperCase() === "MODULE") {
            isShared = true;
            continue;
          }
          if (tk.toUpperCase() === "STATIC" || tk.toUpperCase() === "OBJECT" || tk.toUpperCase() === "INTERFACE") {
            continue;
          }
          const resolved = resolveCppSrc(mf.dirRel, tk);
          if (resolved) srcs.push(resolved);
        }
        if (isShared && srcs.length > 0) {
          const libKeys = new Set([normalizeLibKey(targetName)]);
          if (outputAliases.has(targetName)) libKeys.add(normalizeLibKey(outputAliases.get(targetName)));
          targets.push({ targetName, libKeys, sourceFiles: Array.from(new Set(srcs)).sort(), manifestRel: mf.rel, kind: fn });
        }
      }
    } else if (mf.name === "binding.gyp") {
      try {
        const cleanJson = txt.replace(/#.*$/gm, "");
        const parsed = JSON.parse(cleanJson);
        for (const tgt of parsed?.targets || []) {
          if (!tgt?.target_name || !Array.isArray(tgt.sources)) continue;
          const srcs = tgt.sources.map((s) => resolveCppSrc(mf.dirRel, s)).filter(Boolean);
          if (srcs.length > 0) {
            targets.push({
              targetName: String(tgt.target_name),
              libKeys: new Set([normalizeLibKey(tgt.target_name)]),
              sourceFiles: Array.from(new Set(srcs)).sort(),
              manifestRel: mf.rel,
              kind: "binding.gyp",
            });
          }
        }
      } catch (_) {}
    } else if (mf.name === "setup.py" || mf.name === "meson.build") {
      const clean = txt.replace(/#.*$/gm, " ");
      const extRe =
        mf.name === "setup.py"
          ? /(?:Extension|Pybind11Extension)\s*\(\s*['"]([^'"]+)['"][\s\S]*?\bsources\s*=\s*\[([^\]]+)\]/g
          : /shared_library\s*\(\s*['"]([^'"]+)['"]\s*,\s*\[([^\]]+)\]/g;
      let em;
      while ((em = extRe.exec(clean)) !== null) {
        const rawName = em[1];
        const modTail = rawName.split(".").pop();
        const rawSrcs = em[2].match(/['"]([^'"]+)['"]/g) || [];
        const srcs = rawSrcs.map((s) => resolveCppSrc(mf.dirRel, s.slice(1, -1))).filter(Boolean);
        if (srcs.length > 0) {
          targets.push({
            targetName: rawName,
            libKeys: new Set([normalizeLibKey(rawName), normalizeLibKey(modTail)]),
            sourceFiles: Array.from(new Set(srcs)).sort(),
            manifestRel: mf.rel,
            kind: mf.name,
          });
        }
      }
    }
  }
  return targets;
}

function scanCppExportsForFiles(workspaceRoot, cppFiles) {
  const root = path.resolve(workspaceRoot);
  const exportsByFile = new Map();

  for (const rel of cppFiles) {
    if (!isSafeWorkspaceRegularFile(root, rel)) continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(root, rel), "utf8");
    } catch (_) {
      continue;
    }
    const clean = stripCppComments(raw);
    const jniExports = []; // { javaClass, methodName, line, cName }
    const externCSymbols = []; // { name, line }
    const moduleMacros = []; // { kind, name, line }

    const lines = clean.split(/\r?\n/);
    let inExternCBlock = false;
    let externBraceDepth = 0;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const ln = lines[idx];
      const lineNo = idx + 1;

      if (/\bextern\s+"C"\s*\{/.test(ln)) {
        inExternCBlock = true;
        externBraceDepth = 1;
        continue;
      }
      if (inExternCBlock) {
        for (const ch of ln) {
          if (ch === "{") externBraceDepth += 1;
          else if (ch === "}") externBraceDepth -= 1;
        }
        if (externBraceDepth <= 0) inExternCBlock = false;
      }

      const jniMatch = ln.match(/\bJNIEXPORT\b[\s\S]*?\bJNICALL\s+Java_([A-Za-z0-9_]+)\s*\(/);
      if (jniMatch) {
        const rest = jniMatch[1];
        const lastSep = rest.lastIndexOf("_");
        if (lastSep > 0) {
          const jniMethod = rest.slice(lastSep + 1);
          const jniCls = rest.slice(0, lastSep).replace(/_/g, ".");
          jniExports.push({ javaClass: jniCls, methodName: jniMethod, rawSuffix: rest, line: lineNo, cName: `Java_${rest}` });
        }
      }

      if (inExternCBlock || /\bextern\s+"C"\b/.test(ln) || /__declspec\s*\(\s*dllexport\s*\)/.test(ln)) {
        const fnMatch = ln.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{]*\)\s*(?:\{|;)/);
        if (fnMatch && fnMatch[1] && !["if", "for", "while", "switch", "JNIEXPORT"].includes(fnMatch[1])) {
          externCSymbols.push({ name: fnMatch[1], line: lineNo });
        }
      }

      const napiM = ln.match(/\b(?:NODE_API_MODULE|NAPI_MODULE)\s*\(\s*([A-Za-z0-9_]+)/);
      if (napiM) moduleMacros.push({ kind: "napi", name: napiM[1], line: lineNo });

      const pybM = ln.match(/\bPYBIND11_MODULE\s*\(\s*([A-Za-z0-9_]+)/);
      if (pybM) moduleMacros.push({ kind: "pybind11", name: pybM[1], line: lineNo });
    }

    exportsByFile.set(rel, { jniExports, externCSymbols, moduleMacros });
  }
  return exportsByFile;
}

function linkIntegrationBindings({ pyGraph, cppGraph, jsGraph, javaGraph, webGraph }, workspaceRoot, activeLanguages = new Set()) {
  const allGraphs = [pyGraph, jsGraph, javaGraph].filter(Boolean);
  if (allGraphs.length === 0) return { extraEdges: [], opaqueFiles: [], linkedIntegrationCount: 0 };

  const activeFileMap = new Map();
  const opaqueFiles = [];
  const defsByFile = new Map();
  const defsById = new Map();
  for (const g of [pyGraph, cppGraph, jsGraph, javaGraph, webGraph].filter(Boolean)) {
    for (const f of g.files || []) {
      if (f && f.id && (!activeLanguages.size || activeLanguages.has(f.language))) {
        activeFileMap.set(f.id, f);
      }
    }
    for (const d of g.hierarchy?.definitions || []) {
      if (!d || !d.file) continue;
      if (!defsByFile.has(d.file)) defsByFile.set(d.file, []);
      defsByFile.get(d.file).push(d);
      defsById.set(d.id, d);
    }
  }
  if (activeFileMap.size === 0) return { extraEdges: [], opaqueFiles, linkedIntegrationCount: 0 };

  const { proxies, javaPorts, buildManifests } = scanWorkspaceIntegrationConfigs(workspaceRoot);

  // Resolve Python Settings / ConfigBindings and Java RulesConfig + JSON config overrides cleanly
  const resolvedPythonConfigFnAttr = new Map(); // `${cfgFile}::${fnName}::${attr}` -> { scheme, host, port } | "ambiguous"
  const resolvedSettingsEndpoint = new Map(); // `${cfgFile}::${settingsClass}` -> { scheme, host, port } | "ambiguous"
  const recordSettingsEndpoint = (map, key, epSpec) => {
    const prev = map.get(key);
    if (!prev) {
      map.set(key, epSpec);
    } else if (prev !== "ambiguous") {
      if (prev.scheme !== epSpec.scheme || prev.host !== epSpec.host || prev.port !== epSpec.port) {
        map.set(key, "ambiguous");
      } else if (epSpec.conditional && !prev.conditional) {
        map.set(key, { ...prev, conditional: true });
      }
    }
  };

  for (const f of activeFileMap.values()) {
    if (f.language !== "python") continue;
    const cbs = Array.isArray(f.integrationRefs?.configBindings) ? f.integrationRefs.configBindings : [];
    const clsList = Array.isArray(f.integrationRefs?.settingsClasses) ? f.integrationRefs.settingsClasses : [];
    for (const cb of cbs) {
      const defaults = cb.defaults || {};
      let scheme = typeof defaults.scheme === "string" ? defaults.scheme.toLowerCase() : "http";
      let host = typeof defaults.host === "string" ? defaults.host.toLowerCase() : null;
      let port = Number.isInteger(defaults.port) ? defaults.port : null;
      if (cb.configPath && cb.section) {
        const jsonRes = readSafeJsonConfigSection(workspaceRoot, cb.configPath, cb.section);
        if (!jsonRes.valid || (Array.isArray(cb.section) && !jsonRes.exists)) {
          resolvedPythonConfigFnAttr.set(`${f.id}::${cb.configFn}::${cb.attrName}`, "ambiguous");
          resolvedSettingsEndpoint.set(`${f.id}::${cb.settingsClass}`, "ambiguous");
          continue;
        }
        if (jsonRes.section) {
          if (cb.fieldKeys?.scheme && typeof jsonRes.section[cb.fieldKeys.scheme] === "string") {
            scheme = jsonRes.section[cb.fieldKeys.scheme].toLowerCase();
          }
          if (cb.fieldKeys?.host && typeof jsonRes.section[cb.fieldKeys.host] === "string") {
            host = jsonRes.section[cb.fieldKeys.host].toLowerCase();
          }
          if (cb.fieldKeys?.port && Number.isInteger(jsonRes.section[cb.fieldKeys.port])) {
            port = jsonRes.section[cb.fieldKeys.port];
          }
        }
      }
      if (scheme && host && Number.isInteger(port) && port >= 1 && port <= 65535) {
        const epSpec = { scheme, host, port, conditional: Boolean(cb.conditional) };
        recordSettingsEndpoint(resolvedPythonConfigFnAttr, `${f.id}::${cb.configFn}::${cb.attrName}`, epSpec);
        recordSettingsEndpoint(resolvedSettingsEndpoint, `${f.id}::${cb.settingsClass}`, epSpec);
      }
    }
    // Dataclass settings without explicit configBindings (use defaults if unambiguous)
    for (const sc of clsList) {
      const key = `${f.id}::${sc.name}`;
      if (resolvedSettingsEndpoint.has(key)) continue;
      const fd = sc.fields || {};
      if (typeof fd.host === "string" && Number.isInteger(fd.port) && fd.port >= 1 && fd.port <= 65535) {
        resolvedSettingsEndpoint.set(key, {
          scheme: typeof fd.scheme === "string" ? fd.scheme.toLowerCase() : "http",
          host: fd.host.toLowerCase(),
          port: fd.port,
        });
      }
    }
  }

  // Collect Java configBindings (RulesConfig) across active Java files
  const javaConfigByClass = new Map(); // className -> configBinding
  for (const f of activeFileMap.values()) {
    if (f.language !== "java") continue;
    for (const cb of f.integrationRefs?.configBindings || []) {
      if (!cb.configClass) continue;
      if (javaConfigByClass.has(cb.configClass)) javaConfigByClass.set(cb.configClass, "ambiguous");
      else javaConfigByClass.set(cb.configClass, cb);
    }
  }

  // Strict app-instance & project port/endpoint ownership
  const portsByAppKey = new Map(); // `${file}::${appVar}` -> Set<port>
  const endpointMetaByAppKey = new Map(); // `${file}::${appVar}` -> Array<{ scheme, host, port }>
  const recordAppPort = (fileId, appVar, port, scheme = "http", host = null) => {
    const key = `${fileId}::${appVar || ""}`;
    if (!portsByAppKey.has(key)) portsByAppKey.set(key, new Set());
    portsByAppKey.get(key).add(port);
    if (!endpointMetaByAppKey.has(key)) endpointMetaByAppKey.set(key, []);
    endpointMetaByAppKey.get(key).push({
      scheme: String(scheme || "http").toLowerCase(),
      host: host ? String(host).toLowerCase() : null,
      port,
    });
  };
  const javaMainListens = new Map();

  // Pre-collect conventional plain Java service roots so nested services stay isolated from siblings
  const extractPlainJavaSourceRoot = (fileId, sourceScope) => {
    const clean = String(fileId || "").replace(/\\/g, "/");
    const mStd = clean.match(/^(?:(.+?)\/)?src\/(main|test|[A-Za-z0-9_-]+)\/java\//);
    if (mStd) {
      return { serviceRoot: mStd[1] || "", scope: mStd[2], conventional: true };
    }
    const mSrc = clean.match(/^(.+?)\/src\/[^/]+/);
    if (mSrc) {
      return { serviceRoot: mSrc[1] || "", scope: sourceScope === "test" ? "test" : "main", conventional: true };
    }
    return { serviceRoot: "", scope: sourceScope === "test" ? "test" : "main", conventional: false };
  };
  const plainJavaServiceRoots = new Set();
  for (const f of activeFileMap.values()) {
    if (f.language === "java" && f.javaMeta?.projectKind === "plain" && !f.javaMeta?.projectRoot) {
      const info = extractPlainJavaSourceRoot(f.id, f.javaMeta.sourceScope);
      if (info.conventional && info.serviceRoot) plainJavaServiceRoots.add(info.serviceRoot);
    }
  }

  // Detect conflicting Java project ports across configs in the same project/service scope
  const javaPortsByScopeKey = new Map();
  for (const f of activeFileMap.values()) {
    const listens = f.integrationRefs?.serverListens || [];
    for (const l of listens) {
      if (f.language === "java") {
        if (l.host && Number.isInteger(l.port) && l.port >= 1 && l.port <= 65535) {
          if (l.javaMainDefault) {
            const key = `${f.id}::${l.appVar}::${l.serverVar}`;
            const previous = javaMainListens.get(key);
            const sameEndpoint = previous && previous.port === l.port && previous.host === l.host && previous.scheme === l.scheme;
            javaMainListens.set(key, previous === undefined || sameEndpoint ? l : null);
          } else {
            recordAppPort(f.id, "__java_listen__", l.port, l.scheme || "http", l.host);
          }
        } else if (l.configClass) {
          const jcb = javaConfigByClass.get(l.configClass);
          if (jcb && jcb !== "ambiguous") {
            const loaderOk = !l.loaderMethod || !jcb.loaderMethod || jcb.loaderMethod === l.loaderMethod;
            const hostSlot = jcb.getters && l.hostGetter ? jcb.getters[l.hostGetter] : undefined;
            const portSlot = jcb.getters && l.portGetter ? jcb.getters[l.portGetter] : undefined;
            if (loaderOk && Number.isInteger(hostSlot) && Number.isInteger(portSlot) && hostSlot !== portSlot) {
              const hostSpec = jcb.slots?.[hostSlot] || {};
              const portSpec = jcb.slots?.[portSlot] || {};
              let host = typeof hostSpec.fallback === "string" ? hostSpec.fallback : null;
              let port = Number.isInteger(portSpec.fallback) ? portSpec.fallback : null;
              let validCfg = !(l.hasPathArg && !l.configPathLiteral);
              if (validCfg && l.configPathLiteral && jcb.section) {
                const jr = readSafeJsonConfigSection(workspaceRoot, l.configPathLiteral, jcb.section);
                if (!jr.exists || !jr.valid) {
                  validCfg = false;
                } else if (jr.section) {
                  if (hostSpec.key && typeof jr.section[hostSpec.key] === "string") host = jr.section[hostSpec.key];
                  if (portSpec.key && Number.isInteger(jr.section[portSpec.key])) port = jr.section[portSpec.key];
                }
              }
              if (validCfg && typeof host === "string" && host.length > 0 && Number.isInteger(port) && port >= 1 && port <= 65535) {
                recordAppPort(f.id, "__java_listen__", port, l.scheme || "http", host);
              } else {
                recordAppPort(f.id, "__java_listen__", -1);
              }
            }
          }
        }
        continue;
      }
      if (l.configFnImportSym && l.configAttr) {
        const cfgImp = (f.internal?.inputs || []).find(
          (inp) => inp && inp.kind === "input_import" && inp.status === "resolved" && inp.targetFile && inp.line === l.configFnImportLine
        );
        if (cfgImp) {
          const spec = resolvedPythonConfigFnAttr.get(`${cfgImp.targetFile}::${l.configFnImportSym}::${l.configAttr}`);
          if (spec && spec !== "ambiguous") {
            recordAppPort(f.id, l.appVar || "__py_server__", spec.port, spec.scheme, spec.host);
          } else if (spec === "ambiguous") {
            recordAppPort(f.id, l.appVar || "__py_server__", -1);
          }
        }
        continue;
      }
      if (l.appVar && l.host && Number.isInteger(l.port)) {
        recordAppPort(f.id, l.appVar, l.port, l.scheme || "http", l.host);
      } else if (l.targetRef && l.targetRef.includes(":") && l.host && Number.isInteger(l.port)) {
        const [, symName] = l.targetRef.split(":");
        if (symName) recordAppPort(f.id, symName.trim(), l.port, l.scheme || "http", l.host);
      }
    }
    if (f.language === "java" && f.javaMeta?.projectRoot !== undefined) {
      const projRoot = f.javaMeta.projectRoot === "." ? "" : f.javaMeta.projectRoot;
      const isPlainUnrooted = f.javaMeta.projectKind === "plain" && !projRoot;
      let scopeKey;
      if (!isPlainUnrooted) {
        scopeKey = `explicit:${projRoot}`;
        if (!javaPortsByScopeKey.has(scopeKey)) {
          const matchingCfgs = javaPorts.filter(
            (jp) => isFileInsideScope(jp.dirRel, projRoot) && (jp.dirRel === projRoot || jp.dirRel.startsWith(projRoot ? `${projRoot}/src` : "src"))
          );
          javaPortsByScopeKey.set(scopeKey, new Set(matchingCfgs.map((c) => c.port)));
        }
      } else {
        const info = extractPlainJavaSourceRoot(f.id, f.javaMeta.sourceScope);
        const sr = info.serviceRoot;
        const sc = info.scope;
        scopeKey = `plain:${sr}:${sc}:${info.conventional ? 1 : 0}`;
        if (!javaPortsByScopeKey.has(scopeKey)) {
          const allowedDirs = new Set(
            sc === "test"
              ? [sr ? `${sr}/src/test/resources` : "src/test/resources"]
              : [
                  sr,
                  sr ? `${sr}/src` : "src",
                  sr ? `${sr}/src/resources` : "src/resources",
                  sr ? `${sr}/src/${sc}/resources` : `src/${sc}/resources`,
                ]
          );
          const matchingCfgs = javaPorts.filter((jp) => allowedDirs.has(jp.dirRel));
          const portsFound = new Set(matchingCfgs.map((c) => c.port));
          // Reject conflicts/siblings inside nested serviceRoot (ignore deeper distinct Java service roots)
          if (sr) {
            const belongsToDeeperService = (dirRel) =>
              Array.from(plainJavaServiceRoots).some(
                (otherSr) => otherSr !== sr && otherSr.startsWith(sr + "/") && isFileInsideScope(dirRel, otherSr)
              );
            const isOtherScopeResource = (dirRel) =>
              sc !== "test" && (dirRel === `${sr}/src/test/resources` || dirRel.startsWith(`${sr}/src/test/`));
            const extraInsideService = javaPorts.filter(
              (jp) =>
                isFileInsideScope(jp.dirRel, sr) &&
                !allowedDirs.has(jp.dirRel) &&
                !isOtherScopeResource(jp.dirRel) &&
                !belongsToDeeperService(jp.dirRel)
            );
            if (extraInsideService.length > 0) {
              // Extra/sibling non-conventional config under same serviceRoot: preserve ambiguity if ports differ or reject mixed sibling configs
              for (const ex of extraInsideService) portsFound.add(ex.port);
              if (portsFound.size === 1 && matchingCfgs.length > 0) {
                // Ambiguous sibling resource root under same serviceRoot -> reject
                portsFound.add(-1);
              }
            }
          }
          javaPortsByScopeKey.set(scopeKey, portsFound);
        }
      }
      const projPortSet = javaPortsByScopeKey.get(scopeKey);
      if (projPortSet && projPortSet.size === 1) {
        const onlyPort = projPortSet.values().next().value;
        if (onlyPort > 0) recordAppPort(f.id, "__java_proj__", onlyPort);
      } else if (projPortSet && projPortSet.size > 1) {
        // Conflicting Java server.port configs -> preserve ambiguity (record all valid ports so portSet.size > 1 => rejected)
        for (const p of projPortSet) {
          if (p > 0) recordAppPort(f.id, "__java_proj__", p);
        }
        if (projPortSet.has(-1)) {
          recordAppPort(f.id, "__java_proj__", -1);
        }
      }
    }
  }

  // Collect served mounts keyed by (serverFile, appVar) (Phase 2 -> Phase 3 same-origin evidence)
  const mountsByAppKey = new Map(); // `${srvFile}::${appVar}` -> Set<fsRoot>
  const mountsByFileUnscoped = new Map(); // `${srvFile}` -> Set<fsRoot> (only when appVar absent & single app in file)
  for (const g of [pyGraph, jsGraph].filter(Boolean)) {
    for (const m of g.servedMounts || []) {
      const srcStr = String(m?.source || "");
      const idx = srcStr.lastIndexOf(":");
      const srvFile = idx !== -1 ? srcStr.slice(idx + 1) : "";
      if (srvFile && activeFileMap.has(srvFile)) {
        const r = validateWorkspaceSubdir(workspaceRoot, m.path || ".", "");
        if (r.ok) {
          const av = m.appVar ? String(m.appVar) : "";
          if (av) {
            const k = `${srvFile}::${av}`;
            if (!mountsByAppKey.has(k)) mountsByAppKey.set(k, new Set());
            mountsByAppKey.get(k).add(r.relPosix);
          } else {
            if (!mountsByFileUnscoped.has(srvFile)) mountsByFileUnscoped.set(srvFile, new Set());
            mountsByFileUnscoped.get(srvFile).add(r.relPosix);
          }
        }
      }
    }
  }

  // Order-independent explicit router registration ownership (intra-file + cross-file include_router/use(router))
  const resolveImportedRouterTarget = (srcFileObj, rm) => {
    const inputs = srcFileObj?.internal?.inputs || [];
    const matchedInputs = inputs.filter(
      (inp) =>
        inp &&
        inp.kind === "input_import" &&
        inp.status === "resolved" &&
        inp.targetFile &&
        activeFileMap.has(inp.targetFile) &&
        ((rm.importLine && inp.line === rm.importLine && (!rm.rawSpec || inp.module === rm.rawSpec)) ||
          (rm.rawSpec && inp.module === rm.rawSpec))
    );
    if (matchedInputs.length !== 1) return null;
    const tgtFileObj = activeFileMap.get(matchedInputs[0].targetFile);
    if (!tgtFileObj) return null;
    const tgtRoutes = tgtFileObj.integrationRefs?.routes || [];
    const tgtAppVars = Array.from(new Set(tgtRoutes.map((r) => r.appVar).filter(Boolean)));
    const impSym = rm.importSymbol || "";
    if (impSym && impSym !== "default" && impSym !== "*") {
      // Exact symbol name or exported router/handler factory name
      if (tgtAppVars.includes(impSym)) {
        return { targetFile: tgtFileObj.id, targetAppVar: impSym };
      }
      const hasExportedFactory = (tgtFileObj.internal?.outputs || []).some(
        (o) => o && (o.name === impSym || o.name?.endsWith(`.${impSym}`))
      );
      if (hasExportedFactory && rm.shareMounts) {
        return { targetFile: tgtFileObj.id, targetAppVar: impSym };
      }
      return null;
    }
    // Whole-module CJS / default export ONLY unambiguous when target defines routes on a single router/appVar
    if (tgtAppVars.length === 1) {
      return { targetFile: tgtFileObj.id, targetAppVar: tgtAppVars[0] };
    }
    return null;
  };

  // Accumulate all explicit incoming mounts per `${targetFile}::${targetAppVar}` before resolving (order-independent)
  const incomingRouterRegs = new Map(); // `${targetFile}::${targetAppVar}` -> Array<{ parentFile, parentAppVar, prefix, isCrossFile }>
  const addRouterReg = (targetKey, reg) => {
    if (!incomingRouterRegs.has(targetKey)) incomingRouterRegs.set(targetKey, []);
    incomingRouterRegs.get(targetKey).push(reg);
  };

  // Share served mounts on the same Python HTTP server wiring (e.g. main.py wires make_request_handler & register_all_routes)
  const serverMountsByParent = new Map();
  for (const f of activeFileMap.values()) {
    for (const rm of f.integrationRefs?.routerMounts || []) {
      if (!rm || !rm.appVar || !rm.routerVar) continue;
      if (rm.importLine || rm.rawSpec) {
        const resolvedTgt = resolveImportedRouterTarget(f, rm);
        if (resolvedTgt) {
          addRouterReg(`${resolvedTgt.targetFile}::${resolvedTgt.targetAppVar}`, {
            parentFile: f.id,
            parentAppVar: rm.appVar,
            prefix: rm.prefix || "",
            isCrossFile: resolvedTgt.targetFile !== f.id,
          });
          if (rm.shareMounts) {
            const pKey = `${f.id}::${rm.appVar}`;
            const childMounts = mountsByFileUnscoped.get(resolvedTgt.targetFile);
            if (childMounts && childMounts.size > 0) {
              if (!serverMountsByParent.has(pKey)) serverMountsByParent.set(pKey, new Set());
              for (const m of childMounts) serverMountsByParent.get(pKey).add(m);
            }
          }
        }
      } else if (f.language === "java" && rm.routerClass) {
        const cands = Array.from(activeFileMap.values()).filter(
          (cand) =>
            cand.language === "java" &&
            (cand.integrationRefs?.routes || []).some((r) => r.appVar === rm.routerClass)
        );
        if (cands.length === 1) {
          addRouterReg(`${cands[0].id}::${rm.routerClass}`, {
            parentFile: f.id,
            parentAppVar: "__java_listen__",
            prefix: rm.prefix || "",
            isCrossFile: cands[0].id !== f.id,
          });
        }
      } else {
        // Intra-file explicit mount (app.include_router(router) / app.use(router))
        addRouterReg(`${f.id}::${rm.routerVar}`, {
          parentFile: f.id,
          parentAppVar: rm.appVar,
          prefix: rm.prefix || "",
          isCrossFile: false,
        });
      }
    }
  }

  // Resolve final ports, mounts, and effective mount prefix for every `${file}::${appVar}`
  const resolvedAppOwnership = new Map(); // `${file}::${appVar}` -> { port: number|null, ambiguousPort: boolean, mounts: Set<string>, crossPrefixes: string[], prefixAmbiguous: boolean }
  const resolveAppOwnership = (appKey, stack = new Set()) => {
    if (resolvedAppOwnership.has(appKey)) return resolvedAppOwnership.get(appKey);
    const [fileId, appVar] = appKey.split("::");
    const fObj = activeFileMap.get(fileId);
    const ownPorts = new Set(portsByAppKey.get(appKey) || []);
    const ownMounts = new Set(mountsByAppKey.get(appKey) || []);
    if (serverMountsByParent.has(appKey)) {
      for (const sm of serverMountsByParent.get(appKey)) ownMounts.add(sm);
    }
    const ownMeta = endpointMetaByAppKey.get(appKey) || [];
    let resolvedScheme = ownMeta[0]?.scheme || "http";
    let resolvedHost = ownMeta[0]?.host || null;
    if (fObj && ownMounts.size === 0 && mountsByFileUnscoped.has(fileId)) {
      const fileAppVars = new Set((fObj.integrationRefs?.routes || []).map((r) => r.appVar).filter(Boolean));
      for (const l of fObj.integrationRefs?.serverListens || []) {
        if (l.appVar) fileAppVars.add(l.appVar);
      }
      if (fileAppVars.size <= 1) {
        for (const m of mountsByFileUnscoped.get(fileId)) ownMounts.add(m);
      }
    }

    // Java files inherit unambiguous project config port or explicit HttpServer listen inside same file
    if (fObj?.language === "java") {
      const jProj = portsByAppKey.get(`${fileId}::__java_proj__`) || new Set();
      const jListen = portsByAppKey.get(`${fileId}::__java_listen__`) || new Set();
      const jMeta = endpointMetaByAppKey.get(`${fileId}::__java_listen__`) || [];
      if (jMeta[0]) {
        resolvedScheme = jMeta[0].scheme || resolvedScheme;
        resolvedHost = jMeta[0].host || resolvedHost;
      }
      for (const p of jProj) ownPorts.add(p);
      for (const p of jListen) ownPorts.add(p);
    }

    if (stack.has(appKey)) {
      return { port: null, ambiguousPort: ownPorts.size > 1, scheme: resolvedScheme, host: resolvedHost, mounts: ownMounts, crossPrefixes: [""], prefixAmbiguous: true };
    }
    const nextStack = new Set(stack);
    nextStack.add(appKey);

    const regs = incomingRouterRegs.get(appKey) || [];
    const crossRegs = regs.filter((r) => r.isCrossFile);
    const intraRegs = regs.filter((r) => !r.isCrossFile);

    let ambiguousPort = ownPorts.size > 1;
    let resolvedPort = ownPorts.size === 1 ? ownPorts.values().next().value : null;
    const inheritedMounts = new Set(ownMounts);
    const crossPrefixes = [];
    let prefixAmbiguous = false;

    const considerRegs = (regList, includeCrossPrefix) => {
      if (regList.length === 0) return;
      const seenParentSignatures = new Set();
      const seenPrefixes = new Set();
      const parentOwners = [];
      for (const reg of regList) {
        const pKey = `${reg.parentFile}::${reg.parentAppVar}`;
        seenParentSignatures.add(pKey);
        seenPrefixes.add(reg.prefix || "");
        parentOwners.push({ owner: resolveAppOwnership(pKey, nextStack), prefix: reg.prefix || "" });
      }
      if (seenParentSignatures.size > 1 || seenPrefixes.size > 1) {
        // Registered by multiple distinct apps or with conflicting prefixes -> reject inheritance cleanly
        ambiguousPort = true;
        resolvedPort = null;
        if (includeCrossPrefix) prefixAmbiguous = true;
        return;
      }
      const parentInfo = parentOwners[0].owner;
      if (parentInfo.ambiguousPort) {
        ambiguousPort = true;
        resolvedPort = null;
      } else if (parentInfo.port !== null) {
        if (resolvedPort !== null && resolvedPort !== parentInfo.port) {
          ambiguousPort = true;
          resolvedPort = null;
        } else {
          resolvedPort = parentInfo.port;
          if (parentInfo.scheme) resolvedScheme = parentInfo.scheme;
          if (parentInfo.host) resolvedHost = parentInfo.host;
        }
      }
      for (const pm of parentInfo.mounts) inheritedMounts.add(pm);
      if (includeCrossPrefix && parentOwners[0].prefix) {
        if (!parentInfo.prefixAmbiguous) crossPrefixes.push(parentOwners[0].prefix);
        else prefixAmbiguous = true;
      }
    };

    // Only propagate ports across files when an explicit unambiguous registration exists
    considerRegs(intraRegs, false);
    considerRegs(crossRegs, true);

    const out = {
      port: ambiguousPort ? null : resolvedPort,
      ambiguousPort,
      scheme: resolvedScheme,
      host: resolvedHost,
      mounts: inheritedMounts,
      crossPrefixes: crossPrefixes.length > 0 ? crossPrefixes : [""],
      prefixAmbiguous,
    };
    resolvedAppOwnership.set(appKey, out);
    return out;
  };

  // Collect & index ALL HTTP / SSE endpoints keyed by `${method}|${routePath}|${sse ? 1 : 0}` for O(1) lookup
  const endpointsByKey = new Map(); // `${method}|${routePath}|${sse ? 1 : 0}` -> { byPort: Map<port, Endpoint[]>, byMountRoot: Map<fsRoot, Endpoint[]> }
  const allEndpoints = [];
  const joinMountedRoute = (pfx, subPath) => {
    const p = String(pfx || "").trim().replace(/\/+$/, "");
    const s = normalizeRoutePath(subPath);
    if (!p || p === "/") return s;
    return s === "/" ? p : `${p}${s}`;
  };

  for (const f of activeFileMap.values()) {
    const routes = f.integrationRefs?.routes || [];
    if (routes.length === 0) continue;
    for (const r of routes) {
      const appKey = `${f.id}::${r.appVar || ""}`;
      const ownership = resolveAppOwnership(appKey);
      if (ownership.prefixAmbiguous) continue;
      const mainListen = javaMainListens.get(`${appKey}::${r.serverVar}`);
      const usesMainDefault = !ownership.ambiguousPort && ownership.port === null && Boolean(mainListen);
      const overridable = new Set((f.integrationRefs?.serverListens || [])
        .filter((l) => l.overridablePort && l.appVar === r.appVar).map((l) => l.overridablePort));

      const sseFlag = Boolean(r.sse);
      const method = String(r.method || "GET").toUpperCase();
      for (const crossPfx of ownership.crossPrefixes) {
        const effPath = joinMountedRoute(crossPfx, r.path);
        const ep = {
          uid: `${f.id}:${r.line || 1}:${method}:${effPath}:${sseFlag ? 1 : 0}:${r.appVar || ""}`,
          file: f.id,
          language: f.language,
          method,
          path: effPath,
          line: r.line || 1,
          col: r.col || 1,
          ownerId: r.ownerId || null,
          ownerName: r.ownerName || f.name,
          sse: sseFlag,
          framework: r.framework || f.language,
          appVar: r.appVar || "",
          scheme: usesMainDefault ? mainListen.scheme : ownership.scheme || "http",
          host: usesMainDefault ? mainListen.host : ownership.host || null,
          port: usesMainDefault ? mainListen.port : ownership.port,
          ambiguousPort: ownership.ambiguousPort,
          usesMainDefault,
          servedRoots: Array.from(ownership.mounts),
          overridablePort: overridable.size === 1 ? overridable.values().next().value : null,
        };
        allEndpoints.push(ep);
        const canonPath = canonicalRouteTemplate(effPath);
        const idxKey = `${method}|${canonPath}|${sseFlag ? 1 : 0}`;
        let bucket = endpointsByKey.get(idxKey);
        if (!bucket) {
          bucket = { byPort: new Map(), byMountRoot: new Map() };
          endpointsByKey.set(idxKey, bucket);
        }
        if (ep.port !== null && !ep.ambiguousPort) {
          if (!bucket.byPort.has(ep.port)) bucket.byPort.set(ep.port, []);
          bucket.byPort.get(ep.port).push(ep);
        }
        for (const sr of ep.servedRoots) {
          if (!bucket.byMountRoot.has(sr)) bucket.byMountRoot.set(sr, []);
          bucket.byMountRoot.get(sr).push(ep);
        }
      }
    }
  }

  const buckets = new Map();
  let linkedIntegrationCount = 0;

  const addIntegrationLink = ({
    sourceFile,
    targetFile,
    kind,
    symbolLabel,
    sourceLine,
    sourceOwnerId,
    targetLine,
    targetDefId,
    targetName,
    evidenceText,
    detailText,
    launchState = null,
  }) => {
    const srcObj = activeFileMap.get(sourceFile);
    const tgtObj = activeFileMap.get(targetFile);
    if (!srcObj || !tgtObj) return;

    linkedIntegrationCount += 1;

    // Update target incomingFiles
    tgtObj.incomingFiles = Array.from(new Set([...(tgtObj.incomingFiles || []), sourceFile])).sort();

    // Source file internal output bridge node & internal edge
    if (srcObj.internal) {
      srcObj.internal.outputs = srcObj.internal.outputs || [];
      srcObj.internal.edges = srcObj.internal.edges || [];
      const outKindMap = {
        http_endpoint: "output_http",
        sse_stream: "output_sse",
        subprocess: "output_subprocess",
        native_lib: "output_native",
      };
      const prefixTag =
        kind === "http_endpoint" ? "HTTP" : kind === "sse_stream" ? "SSE" : kind === "subprocess" ? "SUBPROC" : "NATIVE";
      const outId = `out:${kind}:${sourceFile}->${targetFile}:L${sourceLine || 1}`;
      if (!srcObj.internal.outputs.some((o) => o.id === outId)) {
        srcObj.internal.outputs.push({
          id: outId,
          kind: outKindMap[kind] || "output_http",
          integrationKind: kind,
          name: `${prefixTag}: ${symbolLabel}`,
          targetFile,
          targetLine: targetLine || 1,
          targetDefId: targetDefId || null,
          line: sourceLine || 1,
          consumers: [targetFile],
          label: `${prefixTag} ${symbolLabel} -> ${targetFile}`,
          detail: detailText,
          evidence: evidenceText,
          ...(launchState ? { launchState } : {}),
        });
      }
      const comps = srcObj.internal.components || [];
      let srcCompId = sourceOwnerId && comps.some((c) => c.id === sourceOwnerId) ? sourceOwnerId : null;
      if (!srcCompId && sourceOwnerId) {
        const owDef = defsById.get(sourceOwnerId);
        if (owDef?.parentId && comps.some((c) => c.id === owDef.parentId)) srcCompId = owDef.parentId;
      }
      if (!srcCompId) {
        const entryComp = comps.find((c) => c.kind === "entrypoint");
        srcCompId = entryComp ? entryComp.id : comps[0]?.id || null;
      }
      if (srcCompId) {
        srcObj.internal.edges.push({
          source: srcCompId,
          target: outId,
          kind,
          label: `${prefixTag}: ${symbolLabel}`,
          status: "resolved",
          line: sourceLine || 1,
          detail: detailText,
          evidence: evidenceText,
          ...(launchState ? { launchState } : {}),
        });
      }
    }

    // Add integration step to owning definition in Hierarchy
    if (sourceOwnerId && defsById.has(sourceOwnerId)) {
      const owDef = defsById.get(sourceOwnerId);
      owDef.steps = owDef.steps || [];
      owDef.steps.push({
        kind,
        status: "resolved",
        line: sourceLine || 1,
        column: 1,
        label: symbolLabel,
        targetDefId: targetDefId || null,
        targetFile,
        targetLine: targetLine || 1,
        targetColumn: 1,
        targetName: targetName || targetFile,
        detail: detailText,
        evidence: evidenceText,
        ...(launchState ? { launchState } : {}),
      });
    }

    // Bucket workspace integration edge (always separate from call/import!)
    const bKey = `${kind}:${sourceFile}->${targetFile}`;
    if (!buckets.has(bKey)) {
      buckets.set(bKey, {
        id: `ws:int:${bKey}`,
        source: sourceFile,
        target: targetFile,
        kind,
        status: "resolved",
        isCrossLanguage: srcObj.language !== tgtObj.language,
        isIntegration: true,
        integrationCategory: kind,
        ...(launchState ? { launchState } : {}),
        symbols: [],
        lines: [],
        evidence: [],
      });
    }
    const b = buckets.get(bKey);
    if (launchState) {
      b.launchState = b.launchState === "executed" || launchState === "executed" ? "executed" : launchState;
    }
    if (symbolLabel && !b.symbols.includes(symbolLabel)) b.symbols.push(symbolLabel);
    if (Number.isInteger(sourceLine) && !b.lines.includes(sourceLine)) b.lines.push(sourceLine);
    if (evidenceText && !b.evidence.includes(evidenceText)) b.evidence.push(evidenceText);
  };

  // 1 & 2. Link HTTP requests & SSE streams via O(1) indexed lookup & strict proxy precedence
  const proxyMatchesRoute = (px, routePath) => {
    if (px.patternRe) return px.patternRe.test(routePath);
    if (px.pathPrefix === "/") return true;
    return routePath === px.pathPrefix || routePath.startsWith(px.pathPrefix + "/");
  };
  const importedFileAt = (file, line) => {
    const candidates = new Set((file.internal?.inputs || []).filter((inp) =>
      inp?.kind === "input_import" && inp.status === "resolved" && inp.targetFile && inp.line === line
    ).map((inp) => inp.targetFile));
    return candidates.size === 1 ? candidates.values().next().value : null;
  };
  const configuredArguments = new Map();
  for (const source of activeFileMap.values()) {
    for (const use of source.integrationRefs?.configConstructorUses || []) {
      const clientFile = importedFileAt(source, use.classLine);
      if (!clientFile) continue;
      const loader = importedFileAt(source, use.loaderLine);
      const ep = loader && resolvedPythonConfigFnAttr.get(`${loader}::${use.loaderName}::${use.configAttr}`);
      const key = `${clientFile}::${use.className}::${use.param ?? use.paramIndex}`;
      if (!ep || ep === "ambiguous") configuredArguments.set(key, "ambiguous");
      else recordSettingsEndpoint(configuredArguments, key, ep);
    }
  }

  // Possible endpoints for a request whose origin is not known. Method, path, SSE and every
  // known port or mount must still agree. One remaining match stays a candidate.
  const candidates = createCandidateEdges();
  const knownMountRoots = [...mountsByAppKey.values(), ...mountsByFileUnscoped.values()].flatMap((roots) => [...roots]);
  const addHttpCandidates = (f, req, { method, routePath, isSse }, accept, why) => {
    const pool = allEndpoints.filter((ep) =>
      ep.file !== f.id && ep.sse === isSse && (ep.method === method || ep.method === "ANY") &&
      !ep.ambiguousPort && (ep.port === null || ep.port > 0) && accept(ep));
    const exact = pool.filter((ep) => canonicalRouteTemplate(ep.path) === canonicalRouteTemplate(routePath));
    const matches = exact.length ? exact : pool.filter((ep) => routeAccepts(routePath, ep.path));
    candidates.add({
      source: f.id,
      kind: isSse ? "sse_stream" : "http_endpoint",
      targets: matches.map((ep) => ep.file),
      label: isSse ? `SSE ${routePath}` : `${method} ${routePath}`,
      line: req.line,
      column: req.col,
      reason: `${why} ${isSse ? "The SSE route" : "The method and path"} ${exact.length ? (isSse ? "matches" : "match") : `${isSse ? "fits" : "fit"} a parameterized route`} in the target.`,
      isIntegration: true,
      integrationCategory: isSse ? "sse_stream" : "http_endpoint",
    });
  };

  for (const f of activeFileMap.values()) {
    const reqs = f.integrationRefs?.httpRequests || [];
    for (const req of reqs) {
      let parsedUrl = null;
      let originUnknown = Boolean(req.originUnknown);
      if (req.isConfigComposed && req.settingsClass) {
        const sImp = (f.internal?.inputs || []).find(
          (inp) => inp && inp.kind === "input_import" && inp.status === "resolved" && inp.targetFile && inp.line === req.settingsImportLine
        );
        const sKey = sImp ? `${sImp.targetFile}::${req.settingsClass}` : `${f.id}::${req.settingsClass}`;
        const schema = activeFileMap.get(sImp?.targetFile || f.id)?.integrationRefs?.settingsClasses?.find(
          (sc) => sc.name === req.settingsClass
        );
        if (req.takesPath && !schema?.pathUrlMethods?.includes(req.baseUrlMethod)) continue;
        if (req.baseUrlProperty && !schema?.baseUrlProperties?.includes(req.baseUrlMethod)) continue;
        const byName = req.takesPath && configuredArguments.get(`${f.id}::${req.clientClass}::${req.settingsParameter}`);
        const byIndex = req.takesPath && configuredArguments.get(`${f.id}::${req.clientClass}::${req.settingsParameterIndex}`);
        if ((byName && byIndex) && (byName === "ambiguous" || byIndex === "ambiguous" ||
            byName.scheme !== byIndex.scheme || byName.host !== byIndex.host || byName.port !== byIndex.port)) continue;
        const cfgEp = byName || byIndex || (!req.takesPath && resolvedSettingsEndpoint.get(sKey));
        if (cfgEp && cfgEp !== "ambiguous") {
          parsedUrl = {
            isAbsolute: true,
            scheme: cfgEp.scheme,
            host: cfgEp.host,
            port: cfgEp.port,
            routePath: normalizeRoutePath(req.rawUrl),
            conditional: cfgEp.conditional,
          };
        } else if (!cfgEp && (req.takesPath || schema?.baseUrlMethods?.includes(req.baseUrlMethod))) {
          // The settings class builds the URL, but its host or port has no static value.
          originUnknown = true;
          parsedUrl = parseLocalHttpUrl(req.rawUrl);
        }
      } else {
        parsedUrl = parseLocalHttpUrl(req.rawUrl);
      }
      if (!parsedUrl) continue;

      const isSse = Boolean(req.sse || req.kind === "sse");
      const reqMethod = String(req.method || "GET").toUpperCase();
      const reqCanonPath = canonicalRouteTemplate(parsedUrl.routePath);
      const exactBucket = endpointsByKey.get(`${reqMethod}|${reqCanonPath}|${isSse ? 1 : 0}`);
      const anyBucket = endpointsByKey.get(`ANY|${reqCanonPath}|${isSse ? 1 : 0}`);
      const route = { method: reqMethod, routePath: parsedUrl.routePath, isSse };
      const scopedProxies = proxies.filter((px) => isFileInsideScope(f.id, px.scopePrefix));
      if (originUnknown) {
        const routed = scopedProxies.filter((px) => proxyMatchesRoute(px, parsedUrl.routePath));
        if (parsedUrl.isAbsolute || routed.some((px) => !px.canLinkLocally)) continue;
        addHttpCandidates(f, req, route, (ep) => !routed.length || ep.port === null || routed.some((px) => px.port === ep.port),
          "The request base URL is set at runtime.");
        continue;
      }
      const mergedByPort = (port) => {
        const out = [];
        const seenUid = new Set();
        for (const b of [exactBucket, anyBucket]) {
          for (const ep of b?.byPort.get(port) || []) {
            if (!seenUid.has(ep.uid)) { seenUid.add(ep.uid); out.push(ep); }
          }
        }
        return out;
      };
      const mergedMountEntries = () => {
        const out = new Map();
        for (const b of [exactBucket, anyBucket]) {
          for (const [mr, eps] of b?.byMountRoot.entries() || []) {
            if (!out.has(mr)) out.set(mr, []);
            out.get(mr).push(...eps);
          }
        }
        return out;
      };

      let matches = [];
      let proofSummary = "";

      if (parsedUrl.isAbsolute) {
        const portCands = mergedByPort(parsedUrl.port);
        matches = portCands.filter((ep) => {
          if (ep.file === f.id) return false;
          if (ep.scheme && parsedUrl.scheme && ep.scheme !== parsedUrl.scheme) return false;
          if (ep.host && parsedUrl.host && !hostsCompatible(ep.host, parsedUrl.host)) return false;
          return true;
        });
        proofSummary = `origin ${parsedUrl.scheme}://${parsedUrl.host}:${parsedUrl.port} + ${reqMethod} ${parsedUrl.routePath}`;
      } else {
        // Root-relative: evaluate explicit matching proxies FIRST (strictest scope + longest prefix wins)
        const matchingProxies = scopedProxies.filter((px) => proxyMatchesRoute(px, parsedUrl.routePath));

        if (matchingProxies.length > 0) {
          // Order-independent selection of tightest scope & highest specificity
          let maxScopeLen = -1;
          let maxSpec = -1;
          for (const px of matchingProxies) {
            const sLen = px.scopePrefix === "." ? 0 : px.scopePrefix.length;
            if (sLen > maxScopeLen || (sLen === maxScopeLen && px.specificity > maxSpec)) {
              maxScopeLen = sLen;
              maxSpec = px.specificity;
            }
          }
          const winners = matchingProxies.filter(
            (px) => (px.scopePrefix === "." ? 0 : px.scopePrefix.length) === maxScopeLen && px.specificity === maxSpec
          );

          // Conflict check across tied winning proxies
          const sigs = new Set(winners.map((w) => `${w.status}|${w.host || ""}|${w.port || ""}|${w.canLinkLocally ? 1 : 0}`));
          if (sigs.size !== 1) continue; // Conflicting proxies -> never fall back or pick one
          const winner = winners[0];
          if (!winner.canLinkLocally) continue; // Remote, rewrite, redirect, reject, or dynamic -> never fall back to same-origin or looser proxy

          const portCands = mergedByPort(winner.port);
          matches = portCands.filter((ep) => ep.file !== f.id);
          if (matches.length === 1) {
            proofSummary = `proxy (${winner.source} -> port ${winner.port}) + ${reqMethod} ${parsedUrl.routePath}`;
          }
          // NOTE: Do NOT fall through to same-origin if an explicit proxy matched but found 0 or >1 backend routes!
        } else {
          // Same-origin fallback allowed ONLY when zero explicit proxies match this file & route
          const uniqueCands = new Map();
          for (const [mountRoot, eps] of mergedMountEntries().entries()) {
            if (!isFileInsideScope(f.id, mountRoot)) continue;
            for (const ep of eps) {
              if (ep.file !== f.id && !uniqueCands.has(ep.uid)) uniqueCands.set(ep.uid, ep);
            }
          }
          matches = Array.from(uniqueCands.values());
          if (matches.length === 1) {
            proofSummary = `same-origin served mount + ${reqMethod} ${parsedUrl.routePath}`;
          }
        }
      }

      if (matches.length === 0) {
        if (parsedUrl.isAbsolute) {
          addHttpCandidates(f, req, route,
            (ep) => ep.port === null && ep.overridablePort === parsedUrl.port && parsedUrl.scheme === "http",
            `The server uses port ${parsedUrl.port} only if no launch property overrides it.`);
        } else if (scopedProxies.length === 0 && !knownMountRoots.some((r) => isFileInsideScope(f.id, r)) &&
            !f.integrationRefs.routes?.length && !f.integrationRefs.serverListens?.length) {
          addHttpCandidates(f, req, route, (ep) => ep.servedRoots.length === 0,
            "No scanned evidence shows which server delivers this page.");
        }
      }

      // Strictly require unambiguous single match
      if (matches.length !== 1) continue;
      const ep = matches[0];
      if (ep.method === "ANY") proofSummary += " (method-unrestricted handler)";
      if (parsedUrl.conditional) proofSummary += " (workspace configuration default; conditional on overrides)";
      if (ep.usesMainDefault) proofSummary += " (Java main default; conditional on launch arguments)";
      const linkKind = isSse ? "sse_stream" : "http_endpoint";
      const symLabel = isSse ? `SSE ${ep.path}` : `${ep.method === "ANY" ? reqMethod : ep.method} ${ep.path}`;
      const tgtDefs = defsByFile.get(ep.file) || [];
      const tgtDef = tgtDefs.find((d) => d.id === ep.ownerId) || tgtDefs.find((d) => d.line === ep.line) || null;

      addIntegrationLink({
        sourceFile: f.id,
        targetFile: ep.file,
        kind: linkKind,
        symbolLabel: symLabel,
        sourceLine: req.line || 1,
        sourceOwnerId: req.ownerId || null,
        targetLine: tgtDef?.line || ep.line || 1,
        targetDefId: tgtDef?.id || null,
        targetName: ep.ownerName || ep.file,
        evidenceText: proofSummary,
        detailText: `${isSse ? "SSE stream" : "HTTP request"} (${symLabel}) associated by configuration via ${proofSummary}. Runtime routing is unverified`,
      });
    }
  }

  // 3. Link Subprocess entrypoints
  for (const f of activeFileMap.values()) {
    const subs = f.integrationRefs?.subprocesses || [];
    for (const sub of subs) {
      const rawT = String(sub.relTarget || "").replace(/\\/g, "/").replace(/^\.\//, "");
      if (!rawT || rawT === ".." || rawT.startsWith("../") || rawT.startsWith("/") ||
          /^[a-z]:/i.test(rawT) || rawT.includes("\0") || rawT.split("/").some(p => p === "." || p === "..")) continue;

      let targetRel = null;
      if (sub.pathMode === "file_rel") {
        const hit = activeFileMap.has(rawT) ? rawT : null;
        if (hit) targetRel = hit;
        else if (sub.runtime === "local_executable" && isSafeWorkspaceRegularFile(workspaceRoot, rawT)) {
          // Only file metadata is inspected. Never open or execute the target.
          let stat;
          try { stat = fs.lstatSync(path.join(workspaceRoot, rawT)); } catch (_) { continue; }
          if (stat.isFile() && (/\.(?:exe|com|bin)$/i.test(rawT) || (process.platform !== "win32" && (stat.mode & 0o111)))) {
            const opaque = { id: rawT, name: path.posix.basename(rawT), language: "resource",
              opaqueResource: true, incomingFiles: [], internal: { components: [], edges: [], inputs: [], outputs: [] },
              metrics: {} };
            activeFileMap.set(rawT, opaque);
            opaqueFiles.push(opaque);
            targetRel = rawT;
          }
        }
      }
      // Relative CLI arguments depend on the process working directory.
      // A matching workspace filename does not establish that directory.


      if (!targetRel || targetRel === f.id) continue;
      const tgtFile = activeFileMap.get(targetRel);
      if (!tgtFile) continue;

      // Verify runtime matches target file language
      if (sub.runtime === "python" && tgtFile.language !== "python") continue;
      if (sub.runtime === "node" && tgtFile.language !== "javascript" && tgtFile.language !== "typescript") continue;
      if (sub.runtime === "java" && tgtFile.language !== "java") continue;

      const tgtDefs = defsByFile.get(targetRel) || [];
      const entryDef = tgtDefs.find((d) => d.kind === "entrypoint") || tgtDefs[0] || null;
      const isConfiguredOnly = Boolean(sub.configuredOnly || sub.launchState === "configured");
      const launchState = isConfiguredOnly ? "configured" : "executed";
      const evidenceText = sub.runtime === "local_executable"
        ? `explicit workspace executable path '${targetRel}' (file metadata only)`
        : isConfiguredOnly
        ? `configured subprocess (${sub.runtime}) target '${targetRel}' (start() not observed)`
        : `subprocess (${sub.runtime}) static path '${targetRel}'`;
      const detailText = sub.runtime === "local_executable"
        ? `References local executable ${targetRel}; execution is unverified.`
        : isConfiguredOnly
        ? `Configures ${sub.runtime} ProcessBuilder target ${targetRel} (start() not observed)`
        : `Spawns ${sub.runtime} subprocess entrypoint ${targetRel}`;
      addIntegrationLink({
        sourceFile: f.id,
        targetFile: targetRel,
        kind: "subprocess",
        symbolLabel: targetRel,
        sourceLine: sub.line || 1,
        sourceOwnerId: sub.ownerId || null,
        targetLine: entryDef?.line || 1,
        targetDefId: entryDef?.id || null,
        targetName: entryDef?.qualname || tgtFile.name,
        evidenceText,
        detailText,
        launchState,
      });
    }
  }

  // 4. Link Native Shared Libraries (requires enabled C/C++ files + build manifest evidence + optional symbol/JNI proof)
  const activeCppFiles = Array.from(activeFileMap.values())
    .filter((f) => f.language === "cpp")
    .map((f) => f.id);

  if (activeCppFiles.length > 0 && buildManifests.length > 0) {
    const buildTargets = parseBuildTargets(workspaceRoot, buildManifests, activeCppFiles);
    const buildReferencedCpp = Array.from(new Set(buildTargets.flatMap((t) => t.sourceFiles)));
    const cppExports = scanCppExportsForFiles(workspaceRoot, buildReferencedCpp);

    for (const f of activeFileMap.values()) {
      const loads = f.integrationRefs?.nativeLoads || [];
      const javaNativeMethods = f.integrationRefs?.nativeMethods || [];
      if (loads.length === 0) continue;

      for (const ld of loads) {
        const key = normalizeLibKey(ld.libName || ld.rawTarget);
        if (!key) continue;

        const matchingTargets = buildTargets.filter((bt) => bt.libKeys.has(key));
        if (matchingTargets.length !== 1) continue;
        const bt = matchingTargets[0];

        if (ld.kind === "jni" && f.language === "java") {
          // Verify concrete JNIEXPORT matching this Java file's native methods (when declared)
          let linkedAnyJni = false;
          for (const cppRel of bt.sourceFiles) {
            const ex = cppExports.get(cppRel);
            if (!ex || ex.jniExports.length === 0) continue;
            const matchedMethods = ex.jniExports.filter((je) => {
              if (javaNativeMethods.length === 0) return false;
              return javaNativeMethods.some(
                (nm) =>
                  je.rawSuffix === `${nm.fullClass.replace(/\./g, "_")}_${nm.methodName}` ||
                  je.rawSuffix === `${nm.className.replace(/\./g, "_")}_${nm.methodName}` ||
                  (je.methodName === nm.methodName && (je.javaClass === nm.fullClass || je.javaClass === nm.className))
              );
            });
            if (matchedMethods.length > 0) {
              linkedAnyJni = true;
              const cppDefs = defsByFile.get(cppRel) || [];
              const firstJni = matchedMethods[0];
              const tgtDef = cppDefs.find((d) => d.line === firstJni.line || d.name === firstJni.cName) || cppDefs[0] || null;
              const evidenceText = `${bt.manifestRel} (${bt.targetName}) + JNI ${matchedMethods.map((m) => m.methodName).join(", ")}`;
              addIntegrationLink({
                sourceFile: f.id,
                targetFile: cppRel,
                kind: "native_lib",
                symbolLabel: `${bt.targetName} (${matchedMethods.map((m) => m.methodName).slice(0, 2).join(", ")})`,
                sourceLine: ld.line || 1,
                sourceOwnerId: ld.ownerId || null,
                targetLine: firstJni.line || tgtDef?.line || 1,
                targetDefId: tgtDef?.id || null,
                targetName: tgtDef?.qualname || firstJni.cName,
                evidenceText,
                detailText: `JNI native library '${bt.targetName}' backed by ${bt.manifestRel} and C++ export in ${cppRel}`,
              });
            }
          }
          continue;
        }

        // A library basename alone cannot identify a project binary. Associate
        // only a scoped build target with an explicit module or export match.
        const manifestDir = path.posix.dirname(bt.manifestRel);
        const scope = manifestDir === "." ? "" : manifestDir;
        if (!isFileInsideScope(f.id, scope)) continue;
        for (const cppRel of bt.sourceFiles) {
          const ex = cppExports.get(cppRel);
          let proof = null;
          if (ld.kind === "napi") {
            proof = (ex?.moduleMacros || []).find(m =>
              m.kind === "napi" && normalizeLibKey(m.name) === normalizeLibKey(bt.targetName));
          } else if (Array.isArray(ld.symbols) && ld.symbols.length) {
            proof = (ex?.externCSymbols || []).find(sym => ld.symbols.includes(sym.name));
          }
          if (!proof) continue;
          const cppDefs = defsByFile.get(cppRel) || [];
          const tgtDef = cppDefs.find(d => d.line === proof.line) || null;
          const evidenceText = bt.manifestRel + " (" + bt.targetName + ") + " + proof.name;
          addIntegrationLink({sourceFile:f.id, targetFile:cppRel, kind:"native_lib",
            symbolLabel:proof.name, sourceLine:ld.line || 1, sourceOwnerId:ld.ownerId || null,
            targetLine:proof.line, targetDefId:tgtDef?.id || null,
            targetName:tgtDef?.qualname || proof.name, evidenceText,
            detailText:"Build target association via " + evidenceText + ". Runtime loading is unverified."});
        }
      }
    }
  }

  const extraEdges = Array.from(buckets.values()).map((b) => {
    const preview = b.symbols.slice(0, 2).join(", ") + (b.symbols.length > 2 ? ` +${b.symbols.length - 2}` : "");
    const prefix =
      b.kind === "http_endpoint"
        ? "HTTP"
        : b.kind === "sse_stream"
        ? "SSE"
        : b.kind === "subprocess"
        ? "SUBPROC"
        : "NATIVE";
    return {
      ...b,
      label: preview ? `${prefix}: ${preview}` : prefix,
      lines: b.lines.sort((a, c) => a - c),
      detail: `${b.evidence.join(" | ")}`,
    };
  });

  const possibleEdges = candidates.edges(extraEdges).map((e) => ({
    ...e,
    isCrossLanguage: activeFileMap.get(e.source).language !== activeFileMap.get(e.target).language,
  }));
  return { extraEdges: [...extraEdges, ...possibleEdges], opaqueFiles, linkedIntegrationCount };
}

module.exports = {
  INTEGRATION_KINDS,
  linkIntegrationBindings,
  scanWorkspaceIntegrationConfigs,
  parseBuildTargets,
  parseLocalHttpUrl,
  normalizeLibKey,
};
