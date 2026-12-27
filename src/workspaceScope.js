const path = require("path");
const {isSafeWorkspaceRegularFile} = require("./languageRouter");

function isWithinRoot(root, target) {
  if (!root || !target) return false;
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function mappedSourcePath(nav, root, requested) {
  if (!nav || !root || typeof requested !== "string" || !requested || path.isAbsolute(requested)) return false;
  const rel = requested.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rel || rel.split("/").some(p => !p || p === "." || p === "..")) return false;
  const mapped = nav.fileIndex.get(rel) || Array.from(nav.fileIndex.values()).find(f => f.path === rel);
  if (mapped?.opaqueResource || (nav.graph.omittedFiles || []).some(f => f.path === rel && f.opaqueResource)) return false;
  const known = nav.fileIndex.has(rel) || (nav.graph.omittedFiles || []).some(f => f.path === rel);
  return known && isSafeWorkspaceRegularFile(root, rel);
}
module.exports = {isWithinRoot, mappedSourcePath};
