(function (root, factory) {
  const api = factory(
    typeof module === "object" && module.exports
      ? require("./dataflowTrace")
      : root.CircuitDataFlow
  );
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (typeof window !== "undefined") {
    window.CircuitPresentation = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function (dfTrace) {
  const normalizeLevel = (dfTrace && dfTrace.normalizeLevel) || ((l) => (l === "developer" || l === "expert" ? l : "beginner"));
  const humanizeName = (dfTrace && dfTrace.humanizeName) || ((n) => String(n || "value").replace(/[_]+/g, " ").trim());

  const EXPERIENCE_LEVELS = ["beginner", "developer", "expert"];

  const LEVEL_LABELS = {
    beginner: "Beginner",
    developer: "Developer",
    expert: "Expert",
  };

  function pluralize(count, singular, plural) {
    const p = plural || `${singular}s`;
    return `${count} ${count === 1 ? singular : p}`;
  }

  function isVagueIdentifier(name) {
    const s = String(name || "").trim();
    if (!s) return true;
    if (s.length <= 2) return true;
    if (/^[a-z]_?\d+$/i.test(s)) return true;
    return /^(fn|tmp|var|val|res|obj|arg|item|data|foo|bar|baz|qux|cb|op|step_?\d+)$/i.test(s);
  }

  function formatReadableName(name) {
    if (!name) return "value";
    const cleaned = String(name).replace(/\(\)$/, "").trim();
    if (!cleaned) return "value";
    if (cleaned === "<return>") return "output";
    if (isVagueIdentifier(cleaned)) return cleaned;
    return humanizeName(cleaned);
  }

  function formatTargetWords(rawTarget) {
    const s = String(rawTarget || "").replace(/\(\)$/, "").trim();
    if (!s) return "helper";
    if (s.includes(".")) {
      const parts = s.split(".").filter(Boolean);
      if (parts.length >= 2) {
        const head = formatReadableName(parts.slice(0, -1).join(" "));
        const tail = formatReadableName(parts[parts.length - 1]);
        return `${head}'s ${tail}`;
      }
    }
    return formatReadableName(s);
  }

  function joinNaturalList(items) {
    const list = (items || []).filter(Boolean);
    if (list.length === 0) return "";
    if (list.length === 1) return list[0];
    if (list.length === 2) return `${list[0]} and ${list[1]}`;
    return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
  }

  function humanizeCondition(condText) {
    const raw = String(condText || "").trim();
    if (!raw) return "a condition holds";
    let out = raw;
    // Strip zero-arg predicate calls like `r.is_within_bounds()` -> `r is_within_bounds`
    out = out.replace(/([a-zA-Z_][a-zA-Z0-9_]*)\.((?:is|has|can|should)_[a-zA-Z0-9_]+)\(\)/g, "$1 $2");
    out = out.replace(/\(\)/g, "");
    out = out.replace(/\bself\.([a-zA-Z_][a-zA-Z0-9_]*)\b/g, "stored $1");
    out = out.replace(/\b([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\b/g, "$1's $2");
    out = out.replace(/\s+is\s+not\s+None\b/g, " is provided");
    out = out.replace(/\s+is\s+None\b/g, " is not provided");
    out = out.replace(/\bnot\s+([a-zA-Z_][a-zA-Z0-9_' ]*?)(?=\s+(?:and|or)\b|$)/g, "$1 is empty or not set");
    out = out.replace(/\s*>=\s*/g, " is at least ");
    out = out.replace(/\s*<=\s*/g, " is at most ");
    out = out.replace(/\s*>\s*/g, " is above ");
    out = out.replace(/\s*<\s*/g, " is below ");
    out = out.replace(/\s*==\s*/g, " equals ");
    out = out.replace(/\s*!=\s*/g, " does not equal ");
    out = out.replace(/\bnot\s+in\b/g, "is not in");
    const keepWords = new Set([
      "is", "provided", "empty", "set", "at", "least", "most", "above", "below",
      "equals", "does", "not", "equal", "in", "and", "or", "stored", "True", "False", "None",
    ]);
    out = out.replace(/([a-zA-Z][a-zA-Z0-9_]*)/g, (tok) => {
      if (keepWords.has(tok)) return tok;
      if (tok.includes("_") || /[a-z][A-Z]/.test(tok)) return humanizeName(tok);
      return tok;
    });
    return out;
  }

  function withIndefiniteArticle(phrase) {
    const p = String(phrase || "").trim();
    if (!p || isVagueIdentifier(p)) return p;
    if (/^(?:a|an|the|stored|this|that|my|your)\s+/i.test(p)) return p;
    const lastWord = p.split(/\s+/).pop().toLowerCase();
    if (
      lastWord.length > 3 &&
      lastWord.endsWith("s") &&
      !/(?:ss|us|is|ics|status|alias)$/i.test(lastWord)
    ) {
      return p;
    }
    if (/^[aeiou]/i.test(p) && !/^(?:user|unit|uni|use|one)/i.test(p)) {
      return `an ${p}`;
    }
    return `a ${p}`;
  }

  function thirdPersonVerb(verb) {
    const v = String(verb || "").toLowerCase();
    if (!v) return "runs";
    if (v.endsWith("y") && !/[aeiou]y$/.test(v)) return `${v.slice(0, -1)}ies`;
    if (/(?:s|x|z|ch|sh)$/.test(v)) return `${v}es`;
    return `${v}s`;
  }

  function cleanStepInputs(step) {
    const seen = new Set();
    const out = [];
    const expr = String((step && step.expr) || "").trim();
    const rawInputs = (step && step.inputs) || [];
    for (const raw of rawInputs) {
      if (!raw || raw === "self" || raw === "cls") continue;
      if (
        step &&
        step.call &&
        step.op !== "append" &&
        expr.startsWith(`${raw}.`) &&
        rawInputs.length > 1
      ) {
        continue;
      }
      const readable = formatReadableName(raw);
      if (!seen.has(readable)) {
        seen.add(readable);
        out.push(readable);
      }
    }
    return out;
  }

  function inferLikelyMeaning(rawTarget, inputNames, outputName) {
    const base = String(rawTarget || "").split(".").pop().replace(/\(\)$/, "").trim();
    if (!base || isVagueIdentifier(base)) return null;
    const words = base
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/_+/)
      .filter(Boolean);
    if (words.length === 0) return null;

    const verb = words[0];
    const rest = words.slice(1).join(" ");
    const outLabel = outputName && !isVagueIdentifier(outputName) ? outputName : "";

    const sameConcept = (a, b) => {
      if (!a || !b) return false;
      const al = a.toLowerCase();
      const bl = b.toLowerCase();
      return al === bl || al.includes(bl) || bl.includes(al);
    };

    if (/^(load|parse|read|fetch|extract|ingest|decode)$/.test(verb)) {
      const obj = rest || outLabel;
      if (!obj) return null;
      const fromPart = inputNames.length > 0 ? ` from ${joinNaturalList(inputNames.slice(0, 2))}` : "";
      const savePart = outLabel && !sameConcept(obj, outLabel) ? ` to get ${outLabel}` : "";
      return {
        actionBase: `${verb} ${obj}${fromPart}${savePart}`,
        actionThirdPerson: `${thirdPersonVerb(verb)} ${obj}${fromPart}${savePart}`,
      };
    }
    if (/^(detect|check|validate|filter|evaluate|verify|flag|inspect|scan)$/.test(verb)) {
      const primary = inputNames[0] || rest;
      if (!primary) return null;
      const criteria = inputNames.slice(1);
      let againstPart = "";
      if (criteria.length === 1) {
        const c0 = criteria[0];
        const useThe = !isVagueIdentifier(c0) && !/^(?:stored|this|that|my|your)\b|['’]s\b/i.test(c0);
        againstPart = ` against ${useThe ? `the ${c0}` : c0}`;
      } else if (criteria.length > 1) {
        againstPart = ` against ${joinNaturalList(criteria.slice(0, 2))}`;
      }
      const prodPart = outLabel ? ` to produce ${outLabel}` : "";
      const chosenVerb = /^(filter|validate|verify|inspect|scan)$/.test(verb) ? verb : "check";
      return {
        actionBase: `${chosenVerb} ${primary}${againstPart}${prodPart}`,
        actionThirdPerson: `${thirdPersonVerb(chosenVerb)} ${primary}${againstPart}${prodPart}`,
      };
    }
    if (/^(format|render|build|create|make|convert|transform|summarize|generate)$/.test(verb)) {
      const targetObj = rest || outLabel;
      if (!targetObj) return null;
      const targetPhrase = withIndefiniteArticle(targetObj);
      const savePart = outLabel && !sameConcept(targetObj, outLabel) ? ` and save it as ${outLabel}` : "";
      const saveThird = outLabel && !sameConcept(targetObj, outLabel) ? ` and saves it as ${outLabel}` : "";
      if (inputNames.length > 0) {
        return {
          actionBase: `turn ${joinNaturalList(inputNames.slice(0, 2))} into ${targetPhrase}${savePart}`,
          actionThirdPerson: `turns ${joinNaturalList(inputNames.slice(0, 2))} into ${targetPhrase}${saveThird}`,
        };
      }
      return {
        actionBase: `${verb} ${targetPhrase}${savePart}`,
        actionThirdPerson: `${thirdPersonVerb(verb)} ${targetPhrase}${saveThird}`,
      };
    }
    if (/^(compute|calculate|count|score|merge|combine|normalize|apply|adjust)$/.test(verb)) {
      const obj = rest || outLabel || inputNames[0];
      if (!obj) return null;
      const withPart = inputNames.length > 0 ? ` using ${joinNaturalList(inputNames.slice(0, 2))}` : "";
      const savePart = outLabel && !sameConcept(obj, outLabel) ? ` to get ${outLabel}` : "";
      const coreObj = rest || outLabel || "";
      const basePhrase = coreObj ? `${verb} ${coreObj}${withPart}${savePart}` : `${verb}${withPart}${savePart}`;
      const thirdPhrase = coreObj
        ? `${thirdPersonVerb(verb)} ${coreObj}${withPart}${savePart}`
        : `${thirdPersonVerb(verb)}${withPart}${savePart}`;
      return {
        actionBase: basePhrase.replace(/\s+/g, " ").trim(),
        actionThirdPerson: thirdPhrase.replace(/\s+/g, " ").trim(),
      };
    }
    return null;
  }

  function describeCallBeginner(callInfo, inputNames, targetName, opts = {}) {
    const compact = Boolean(opts.compact);
    const journeyMode = Boolean(opts.journeyMode);
    const inBranch = Boolean(opts.inBranch);
    const isReturn = Boolean(opts.isReturn);
    const isAttrWrite = Boolean(opts.isAttrWrite);
    const isUpdate = Boolean(opts.isUpdate);
    const inText = inputNames.length > 0 ? joinNaturalList(inputNames.slice(0, 4)) : "";
    const outText = targetName ? formatReadableName(targetName) : "";

    if (!callInfo) {
      return compact ? "runs an action" : "Runs an action.";
    }

    if (callInfo.status === "dynamic") {
      const passPart = inText ? `Passes ${inText} to a step chosen when the program runs` : "Runs a step chosen when the program runs";
      if (compact) {
        return outText ? `${passPart.toLowerCase()} for ${outText}` : passPart.toLowerCase();
      }
      if (isReturn) {
        return `${passPart} and returns whatever comes back (cannot be known ahead of time).`;
      }
      if (outText) {
        return `${passPart} and saves whatever comes back as ${outText}.`;
      }
      return `${passPart}, so what it runs cannot be known ahead of time.`;
    }

    const rawTgt = callInfo.target || "helper";
    const callWords = formatTargetWords(rawTgt);

    if (callInfo.status === "unresolved") {
      const passPart = inText ? `Passes ${inText} to ${callWords}` : `Calls ${callWords}`;
      if (compact) {
        return outText ? `${passPart.toLowerCase()} for ${outText}` : passPart.toLowerCase();
      }
      if (isReturn) {
        return `${passPart}, which is outside the files CircuitLens can see, so what comes back cannot be known ahead of time.`;
      }
      if (outText) {
        return `${passPart}, which is outside the files CircuitLens can see, so what comes back as ${outText} is unknown.`;
      }
      return `${passPart}, which is outside the files CircuitLens can see.`;
    }

    if (callInfo.status === "external") {
      const langTitle = opts.language === "typescript" ? "TypeScript" : opts.language === "javascript" ? "JavaScript" : opts.language === "java" ? "Java" : opts.language === "cpp" ? "C++" : "Python";
      const builtInLead = inText ? `Uses ${langTitle}'s built-in ${rawTgt} on ${inText}` : `Uses ${langTitle}'s built-in ${rawTgt}`;
      if (compact) {
        return outText ? `${builtInLead.toLowerCase()} for ${outText}` : builtInLead.toLowerCase();
      }
      if (isReturn) {
        return `${builtInLead} and returns the output.`;
      }
      if (outText) {
        return `${builtInLead} and stores it as ${outText}.`;
      }
      return `${builtInLead}.`;
    }

    // Resolved internal call or class instantiation
    if (callInfo.isClass) {
      const classPhrase = withIndefiniteArticle(callWords);
      const createPart = inText ? `Creates ${classPhrase} using ${inText}` : `Creates ${classPhrase}`;
      if (compact) {
        if (isReturn) return `returns a new ${callWords}${inText ? ` using ${inText}` : ""}`;
        return outText ? `creates ${classPhrase}${inText ? ` using ${inText}` : ""} for ${outText}` : createPart.toLowerCase();
      }
      if (isReturn) {
        return `${createPart} and returns it.`;
      }
      if (outText) {
        return isAttrWrite
          ? `${createPart} and saves it onto this item's ${outText}.`
          : `${createPart} and keeps it as ${outText}.`;
      }
      return `${createPart}.`;
    }

    const opaque = isVagueIdentifier(rawTgt.split(".").pop());
    const likely = opaque ? null : inferLikelyMeaning(rawTgt, inputNames, outText);
    if (likely) {
      if (compact) {
        return isReturn ? `${likely.actionThirdPerson} and returns it` : likely.actionThirdPerson;
      }
      if (journeyMode) {
        const cap = likely.actionThirdPerson.charAt(0).toUpperCase() + likely.actionThirdPerson.slice(1);
        return `${cap}${isReturn && inBranch ? " and returns it" : ""}.`;
      }
      return `It appears to ${likely.actionBase}${isReturn && inBranch ? " and return it" : ""}.`;
    }

    const helperLabel = opaque ? `helper ${callWords} (whose name does not explain its role)` : callWords;
    const passLead = inText ? `Passes ${inText} to ${helperLabel}` : `Runs ${helperLabel}`;

    if (compact) {
      if (isReturn) return `${passLead.toLowerCase()} and returns the output`;
      return outText ? `${passLead.toLowerCase()} for ${outText}` : passLead.toLowerCase();
    }

    if (isReturn) {
      return `${passLead} and returns what comes back.`;
    }
    if (outText) {
      if (isAttrWrite) {
        return `${passLead} and saves it onto this item's ${outText}.`;
      }
      if (isUpdate) {
        return `${passLead} and updates ${outText}.`;
      }
      return `${passLead} and gets back ${outText}.`;
    }
    return `${passLead}.`;
  }

  function describeOpBeginner(step, opts = {}) {
    if (!step) return "";
    const compact = Boolean(opts.compact);
    const journeyMode = Boolean(opts.journeyMode);
    const kind = step.kind;
    const rawTarget = step.target || "";
    const target = rawTarget ? formatReadableName(rawTarget) : "";
    const inputs = cleanStepInputs(step);

    // The table and key select the callee. The data-flow inputs also contain
    // those names, so they cannot be treated as the call's argument list.
    const indexedCall = step.call && String(step.expr || "").match(/^\s*([\w.]+)\s*\[([^\]]+)\]\s*\(/);
    if (indexedCall && ["assign", "attr_write", "update", "call", "return"].includes(kind)) {
      const tableName = formatReadableName(indexedCall[1]);
      const key = indexedCall[2].trim();
      const keyName = /^[a-zA-Z_]\w*$/.test(key) ? formatReadableName(key) : key;
      const action = `calls the step selected from ${tableName} using ${keyName}`;
      if (compact) return kind === "return" ? `${action} and returns its result` : action;
      const lead = action.charAt(0).toUpperCase() + action.slice(1);
      if (kind === "return") return `${lead} and returns its result.`;
      if (kind === "attr_write") return `${lead} and saves the result on this item as ${target}.`;
      if (kind === "update") return `${lead} and updates ${target}.`;
      if (kind === "assign" && target) return `${lead} and saves the result as ${target}.`;
      return `${lead}.`;
    }

    const saveSuffix = (verbWord) => {
      if (compact) return `for ${target}`;
      if (kind === "attr_write") return `and saves it onto this item's ${target}`;
      if (kind === "update") return `and updates ${target}`;
      return `and ${verbWord || "keeps it as"} ${target}`;
    };

    if (kind === "nested_def") {
      return `Defines an inner helper named ${formatReadableName(step.name)} for local steps.`;
    }
    if (kind === "assign" || kind === "attr_write" || kind === "update") {
      if (step.op === "add") {
        const core = inputs.length >= 2
          ? `Adds ${joinNaturalList(inputs)} together`
          : `Adds the values${inputs[0] ? ` in ${inputs[0]}` : ""}`;
        return compact ? `${core.toLowerCase()} for ${target}` : `${core} to get ${target}.`;
      }
      if (step.op === "subtract") {
        const core = inputs.length >= 2
          ? `Subtracts ${inputs[1]} from ${inputs[0]}`
          : `Subtracts a value`;
        return compact ? `${core.toLowerCase()} for ${target}` : `${core} ${saveSuffix("stores it as")}.`;
      }
      if (step.op === "multiply") {
        const core = inputs.length >= 2
          ? `Multiplies ${joinNaturalList(inputs)}`
          : `Multiplies ${inputs[0] || "the value"}`;
        return compact ? `${core.toLowerCase()} for ${target}` : `${core} to get ${target}.`;
      }
      if (step.op === "divide" || step.op === "remainder") {
        const core = inputs.length >= 2
          ? `Divides ${inputs[0]} by ${inputs[1]}`
          : `Divides ${inputs[0] || "the value"}`;
        return compact ? `${core.toLowerCase()} for ${target}` : `${core} to get ${target}.`;
      }
      if (step.op === "count") {
        return compact
          ? `counts items in ${inputs[0] || "the collection"} for ${target}`
          : `Counts how many items are in ${inputs[0] || "the collection"} and stores the count as ${target}.`;
      }
      if (step.op === "sort") {
        return compact
          ? `sorts ${inputs[0] || "the items"} for ${target}`
          : `Sorts ${inputs[0] || "the items"} in order and stores them as ${target}.`;
      }
      if (step.op === "pick_extreme") {
        return compact
          ? `picks the ${step.call?.target || "extreme"} value for ${target}`
          : `Picks the ${step.call?.target || "extreme"} value${inputs[0] ? ` from ${inputs[0]}` : ""} and stores it as ${target}.`;
      }
      if (step.op === "round") {
        return compact
          ? `rounds ${inputs[0] || "the value"} for ${target}`
          : `Rounds ${inputs[0] || "the value"} and stores it as ${target}.`;
      }
      if (step.op === "append") {
        const added = inputs[1] || "an item";
        return compact ? `adds ${added} to ${target}` : `Adds ${added} into ${target}.`;
      }
      if (step.call) {
        return describeCallBeginner(step.call, inputs, rawTarget, {
          compact,
          journeyMode,
          inBranch: Boolean(step.inBranch),
          isAttrWrite: kind === "attr_write",
          isUpdate: kind === "update",
        });
      }
      if (step.op === "build_list" || step.op === "build_set") {
        const container = step.op === "build_set" ? "set" : "list";
        if (inputs.length === 0) {
          return compact ? `starts an empty ${container} for ${target}` : `Starts an empty ${container} named ${target}.`;
        }
        return compact
          ? `builds a ${container} from ${joinNaturalList(inputs)} for ${target}`
          : `Builds a ${container} from ${joinNaturalList(inputs)} and stores it as ${target}.`;
      }
      if (step.op === "build_dict") {
        if (inputs.length === 0) {
          return compact ? `starts an empty lookup table for ${target}` : `Starts an empty lookup table named ${target}.`;
        }
        return compact
          ? `builds a lookup table from ${joinNaturalList(inputs)} for ${target}`
          : `Builds a lookup table from ${joinNaturalList(inputs)} and stores it as ${target}.`;
      }
      if (step.op === "format_text") {
        return compact
          ? `formats text${inputs.length ? ` using ${joinNaturalList(inputs)}` : ""} for ${target}`
          : `Formats text${inputs.length ? ` using ${joinNaturalList(inputs)}` : ""} and stores it as ${target}.`;
      }
      if (step.op === "lookup") {
        return compact
          ? `looks up an entry${inputs[0] ? ` in ${inputs[0]}` : ""} for ${target}`
          : `Looks up an entry${inputs[0] ? ` from ${inputs[0]}` : ""} and stores it as ${target}.`;
      }
      if (step.op === "literal") {
        return compact ? `sets ${target} to ${step.expr || "a fixed value"}` : `Starts ${target} at ${step.expr || "a fixed value"}.`;
      }
      if (step.op === "copy") {
        const src = inputs[0] || step.expr || "that value";
        if (compact) {
          return kind === "attr_write" ? `saves ${src} onto this item's ${target}` : `sets ${target} to ${src}`;
        }
        return kind === "attr_write"
          ? `Saves ${src} onto this item's ${target}.`
          : `Sets ${target} to ${src}.`;
      }
      if (compact) {
        return `sets ${target}${inputs.length ? ` using ${joinNaturalList(inputs)}` : ""}`;
      }
      return `${step.isAwait ? "Waits for and computes" : "Computes"} ${target}${inputs.length ? ` from ${joinNaturalList(inputs)}` : ""}.`;
    }

    if (kind === "call") {
      if (step.op === "append" && inputs.length > 0) {
        const rawListName = step.call?.target && step.call.target.endsWith(".append")
          ? step.call.target.slice(0, -7)
          : "";
        const listLabel = rawListName ? formatReadableName(rawListName) : inputs[0];
        const addedItems = rawListName
          ? inputs.filter((inp) => inp !== listLabel)
          : inputs.slice(1);
        const added = addedItems.join(", ") || "an item";
        return compact ? `adds ${added} to ${listLabel}` : `Adds ${added} into ${listLabel}.`;
      }
      return describeCallBeginner(step.call, inputs, "", { compact, journeyMode, inBranch: Boolean(step.inBranch) });
    }

    if (kind === "callback") {
      const lowerFirst = (str) => (str ? str.charAt(0).toLowerCase() + str.slice(1) : "");
      const inner = (step.steps || [])
        .map((sub) => describeOpBeginner(sub, { compact: true }))
        .filter(Boolean)
        .slice(0, 2);
      const innerPhrase = inner.length
        ? inner.map((s) => lowerFirst(s.replace(/\.+$/, ""))).join(", then ")
        : "";
      if (compact) {
        return innerPhrase
          ? `sets up a callback that runs later to ${innerPhrase}`
          : "sets up a callback that runs later when triggered";
      }
      return innerPhrase
        ? `Sets up a deferred callback (runs when triggered, not immediately) to ${innerPhrase}.`
        : "Sets up a deferred callback (runs when triggered, exact timing depends on runtime events).";
    }

    if (kind === "branch") {
      const lowerFirst = (str) => (str ? str.charAt(0).toLowerCase() + str.slice(1) : "");
      const joinClause = (arr) =>
        arr.map((s) => lowerFirst(s.replace(/\.+$/, ""))).join(", then ");
      const cond = humanizeCondition(step.condition);
      if (Array.isArray(step.branches)) {
        const count = step.branches.length;
        if (step.branchKind === "try") {
          return `Tries a step and catches errors if something fails (${count} paths).`;
        }
        return `Checks whether ${cond}${step.hasElse ? ", or handles the other case" : ""}.`;
      }
      const thenList = (step.thenSteps || []).map((sub) => describeOpBeginner(sub, { compact: true })).filter(Boolean).slice(0, 2);
      const elseList = (step.elseSteps || []).map((sub) => describeOpBeginner(sub, { compact: true })).filter(Boolean).slice(0, 2);
      const thenClause = thenList.length ? joinClause(thenList) : "runs the guarded step";
      if (elseList.length > 0) {
        return `If ${cond}, ${thenClause}. Otherwise, ${joinClause(elseList)}.`;
      }
      if (step.hasElse) {
        return `If ${cond}, ${thenClause}. Otherwise, takes the alternate path.`;
      }
      return `If ${cond}, ${thenClause}.`;
    }

    if (kind === "loop") {
      if (step.loopKind === "while") {
        return `Repeats the inner steps while ${humanizeCondition(step.condition)}.`;
      }
      const itemName = formatReadableName(step.target || "each item");
      const colName = formatReadableName(step.iterExpr || "the items");
      const bodyList = (step.bodySteps || []).map((sub) => describeOpBeginner(sub, { compact: true })).filter(Boolean).slice(0, 2);
      const bodyClause = bodyList.length ? ` and ${bodyList.map((s) => s.charAt(0).toLowerCase() + s.slice(1).replace(/\.+$/, "")).join(", then ")}` : "";
      return `${step.isAsync ? "Asynchronously steps" : "Steps"} through ${colName} one ${itemName} at a time${bodyClause}.`;
    }

    if (kind === "with") {
      return `${step.isAsync ? "Asynchronously opens" : "Opens"} ${formatReadableName(step.context || "a resource")} for a scoped block and cleans it up afterward.`;
    }

    if (kind === "try") {
      const handlers = (step.handlers || []).join(", ");
      return `Tries a block of steps and catches ${handlers || "errors"} if something goes wrong.`;
    }

    if (kind === "return") {
      if (!step.expr || step.expr === "None") {
        return compact
          ? "finishes without returning a value"
          : `Finishes here${step.inBranch ? " when this condition applies" : ""} without returning a value.`;
      }
      if (step.call) {
        return describeCallBeginner(step.call, inputs, "", {
          compact,
          journeyMode,
          inBranch: Boolean(step.inBranch),
          isReturn: true,
        });
      }
      let retText;
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(step.expr)) {
        retText = formatReadableName(step.expr);
      } else if (/^["']/.test(step.expr)) {
        retText = step.expr;
      } else if (inputs.length > 0) {
        retText = `the value computed from ${joinNaturalList(inputs)}`;
      } else {
        retText = "a fixed value";
      }
      if (compact) return `returns ${retText}`;
      return `Returns ${retText}${step.inBranch ? " when this condition applies" : ""}.`;
    }

    if (kind === "raise") {
      return `Stops and reports an error.`;
    }

    return "Performs a step.";
  }

  function describeOpDeveloper(step) {
    if (!step) return "";
    const ln = `L${step.line}`;
    if (step.kind === "nested_def") return `${ln}: defines nested ${step.name}()`;
    if (step.kind === "callback") {
      const inner = (step.steps || []).map((sub) => sub.call?.target || sub.expr || sub.kind).filter(Boolean).slice(0, 3);
      return `${ln}: deferred callback (${(step.steps || []).length} step(s)${inner.length ? `: ${inner.join(", ")}` : ""}) — runs when triggered`;
    }
    if (step.kind === "branch") {
      if (Array.isArray(step.branches)) {
        return `${ln}: ${step.condition || step.branchKind} (${step.branches.length} path(s))`;
      }
      const elseTag = step.hasElse ? " / else" : "";
      return `${ln}: if ${step.condition}${elseTag}`;
    }
    if (step.kind === "loop") {
      if (step.loopKind === "while") return `${ln}: while ${step.condition}`;
      return `${ln}: ${step.isAsync ? "async " : ""}for ${step.target} in ${step.iterExpr}`;
    }
    if (step.kind === "try") return `${ln}: try / except (${(step.handlers || []).join(", ")})`;
    if (step.kind === "with") return `${ln}: ${step.isAsync ? "async " : ""}with ${step.context}${step.asVar ? ` as ${step.asVar}` : ""}`;
    if (step.kind === "return") return `${ln}: return ${step.expr || "None"}${step.inBranch ? " (branch)" : ""}`;
    if (step.kind === "raise") return `${ln}: raise ${step.expr}`;
    if (step.kind === "assign" || step.kind === "attr_write") return `${ln}: ${step.target} = ${step.expr}`;
    if (step.kind === "update") return `${ln}: ${step.expr}`;
    if (step.kind === "call") return `${ln}: ${step.expr}`;
    return `${ln}: ${step.expr || step.kind}`;
  }

  function describeOpExpert(step) {
    if (!step) return "";
    const span = step.endLine && step.endLine !== step.line ? `L${step.line}-${step.endLine}` : `L${step.line}`;
    if (step.kind === "callback") {
      const inner = (step.steps || [])
        .map((sub) => {
          if (sub.call) {
            const tLoc = sub.call.targetFile
              ? ` -> ${sub.call.targetFile}${sub.call.targetLine ? `:${sub.call.targetLine}` : ""}`
              : "";
            return `${sub.call.target}() [${sub.call.status}]${tLoc}`;
          }
          return sub.expr || sub.kind;
        })
        .filter(Boolean)
        .slice(0, 3);
      return `${span} [callback · deferred]: runs when triggered -> ${(step.steps || []).length} op(s)${inner.length ? ` (${inner.join("; ")})` : ""}`;
    }
    if (step.kind === "branch") {
      if (Array.isArray(step.branches)) {
        return `${span} [branch · possible]: ${step.condition || step.branchKind} -> ${step.branches.length} arm(s)`;
      }
      const thenCount = (step.thenSteps || []).length;
      const elseCount = (step.elseSteps || []).length;
      return `${span} [branch · possible]: if (${step.condition}) -> ${thenCount} op(s)${step.hasElse ? `; else -> ${elseCount} op(s)` : ""}`;
    }
    if (step.kind === "loop") {
      return `${span} [loop · ${step.loopKind}]: ${step.loopKind === "for" ? `${step.target} <- ${step.iterExpr}` : step.condition} (${(step.bodySteps || []).length} body op(s))`;
    }
    if (step.kind === "return") {
      const cert = step.inBranch ? "possible" : "direct";
      return `${span} [return · ${cert}]: ${step.expr || "None"}`;
    }
    if (step.call) {
      const binds = step.call.bindings && step.call.bindings.length ? ` bindings=[${step.call.bindings.join(", ")}]` : "";
      const tgtLoc = step.call.targetFile ? ` -> ${step.call.targetFile}${step.call.targetLine ? `:${step.call.targetLine}` : ""}` : "";
      return `${span} [${step.kind} · ${step.call.status}]: ${step.target ? `${step.target} = ` : ""}${step.call.target}()${tgtLoc}${binds}`;
    }
    return `${span} [${step.kind}:${step.op || "op"}]: ${step.expr || step.target || ""}`;
  }

  function collectCallSitesFromSteps(steps, out = []) {
    for (const s of steps || []) {
      if (s.call) {
        const line = s.call.line || s.line;
        const column = Number.isInteger(s.call.column) ? s.call.column : (Number.isInteger(s.column) ? s.column : undefined);
        out.push(
          s.call.line === line && s.call.column === column
            ? s.call
            : { ...s.call, ...(line ? { line } : {}), ...(column !== undefined ? { column } : {}) }
        );
      }
      if (s.steps) collectCallSitesFromSteps(s.steps, out);
      if (s.thenSteps) collectCallSitesFromSteps(s.thenSteps, out);
      if (s.elseSteps) collectCallSitesFromSteps(s.elseSteps, out);
      if (s.bodySteps) collectCallSitesFromSteps(s.bodySteps, out);
      if (Array.isArray(s.branches)) {
        for (const arm of s.branches) collectCallSitesFromSteps(arm.steps, out);
      }
    }
    return out;
  }

  function collectStepsFlat(steps, out = []) {
    for (const s of steps || []) {
      out.push(s);
      if (s.steps) collectStepsFlat(s.steps, out);
      if (s.thenSteps) collectStepsFlat(s.thenSteps, out);
      if (s.elseSteps) collectStepsFlat(s.elseSteps, out);
      if (s.bodySteps) collectStepsFlat(s.bodySteps, out);
      if (Array.isArray(s.branches)) {
        for (const arm of s.branches) collectStepsFlat(arm.steps, out);
      }
    }
    return out;
  }

  function stepUsesInferredMeaning(step) {
    if (!step || !step.call || step.call.status !== "resolved" || step.call.isClass) return false;
    const rawTgt = step.call.target || "";
    if (isVagueIdentifier(rawTgt.split(".").pop())) return false;
    const inputs = cleanStepInputs(step);
    const outText = step.target ? formatReadableName(step.target) : "";
    return Boolean(inferLikelyMeaning(rawTgt, inputs, outText));
  }

  function buildBeginnerCallableSequence(callable) {
    const steps = (callable && callable.steps) || [];
    const callSteps = steps.filter((s) => s.call && (s.kind === "assign" || s.kind === "attr_write" || s.kind === "update" || s.kind === "call" || s.kind === "return"));
    if (callSteps.length < 2) return null;
    // Favor pipeline-style sequences where top-level steps are primarily sequential calls (no complex branches/loops dominating)
    const nonCallTop = steps.filter((s) => !s.call && s.kind !== "nested_def");
    if (nonCallTop.length > callSteps.length) return null;

    const selected = callSteps.slice(0, 4);
    const hasInferred = selected.some(stepUsesInferredMeaning);
    const sentences = selected.map((s, idx) => `${idx + 1}. ${describeOpBeginner(s, { journeyMode: true })}`);
    const params = (callable.params || [])
      .filter((p) => p.name !== "self" && p.name !== "cls")
      .map((p) => formatReadableName(p.name));
    const startIntro = params.length > 0
      ? `Starts with ${joinNaturalList(params.slice(0, 4))}${params.length > 4 ? ", and more inputs" : ""}. `
      : "";
    const uncertainIntro = hasInferred ? "It appears to follow these steps: " : "";
    const extraNote = callSteps.length > 4 ? ` Continues through ${pluralize(callSteps.length - 4, "more call")}.` : "";
    const asyncNote = callable.isAsync ? " Runs asynchronously so it can wait for other tasks." : "";
    return {
      text: `${startIntro}${uncertainIntro}${sentences.join(" ")}${extraNote}${asyncNote}`,
      sentences,
      stepCount: selected.length,
    };
  }

  function describeReturnPhraseForPurpose(callable, steps) {
    const returnsList = callable.returnsList || [];
    const meaningful = returnsList.filter((r) => r.expr && r.expr !== "None");
    if (meaningful.length === 0) {
      if ((callable.writesFields || []).length > 0) {
        return "updates stored state on this item";
      }
      return "";
    }
    const returnSteps = collectStepsFlat(steps).filter((s) => s.kind === "return" && s.expr && s.expr !== "None");
    const callRet = returnSteps.find((s) => s.call);
    if (callRet && callRet.call) {
      if (callRet.call.status === "dynamic") {
        return "returns whatever a step chosen when the program runs produces";
      }
      if (callRet.call.status === "unresolved") {
        return "returns the output of an outside call that could not be followed";
      }
      if (callRet.call.status === "resolved") {
        const words = formatTargetWords(callRet.call.target);
        return `returns what ${words} produces`;
      }
    }
    const plainNames = meaningful.filter((r) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(r.expr));
    if (plainNames.length === meaningful.length) {
      const names = Array.from(new Set(plainNames.map((r) => formatReadableName(r.expr))));
      return `returns ${joinNaturalList(names.slice(0, 2))}`;
    }
    if (returnSteps.length > 0) {
      const ins = cleanStepInputs(returnSteps[0]);
      if (ins.length > 0) {
        return `returns the value computed from ${joinNaturalList(ins.slice(0, 2))}`;
      }
    }
    return "returns the resulting value";
  }

  function inferMeaningfulOutcomeNoun(callable, steps) {
    const returnsList = (callable && callable.returnsList) || [];
    const meaningful = returnsList.filter((r) => r.expr && r.expr !== "None");
    if (meaningful.length === 0) return null;

    const returnSteps = collectStepsFlat(steps).filter((s) => s.kind === "return" && s.expr && s.expr !== "None");
    const callRets = returnSteps.filter((s) => s.call);
    if (callRets.length === 1 && callRets.length === returnSteps.length) {
      const c = callRets[0].call;
      if (c.status === "resolved") {
        if (c.isClass) {
          return withIndefiniteArticle(formatTargetWords(c.target));
        }
        const base = String(c.target || "").split(".").pop().replace(/\(\)$/, "").trim();
        if (base && !isVagueIdentifier(base)) {
          const words = base
            .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
            .toLowerCase()
            .split(/_+/)
            .filter(Boolean);
          const verb = words[0];
          const rest = words.slice(1).join(" ");
          if (
            /^(format|render|build|create|make|convert|transform|summarize|generate|produce|compute|calculate|load|parse|read|fetch|extract|ingest|decode|prepare|compile)$/.test(verb) &&
            rest &&
            !isVagueIdentifier(rest)
          ) {
            return withIndefiniteArticle(rest);
          }
        }
      }
      return null;
    }

    const plainNames = meaningful.filter((r) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(r.expr));
    if (plainNames.length === meaningful.length) {
      const firstExpr = plainNames[0].expr;
      if (!isVagueIdentifier(firstExpr) && !/^(result|out|output|ret|value|values)$/i.test(firstExpr)) {
        return formatReadableName(firstExpr);
      }
    }
    return null;
  }

  function buildBeginnerCallablePurpose(callable, file) {
    const params = (callable.params || []).filter((p) => p.name !== "self" && p.name !== "cls").map((p) => formatReadableName(p.name));
    const steps = callable.steps || [];
    const callSites = collectCallSitesFromSteps(steps);
    const writesFields = callable.writesFields || [];
    const limits = callable.limits || {};

    if (steps.length === 0) {
      if (params.length > 0) {
        return `Takes ${joinNaturalList(params)} and has no steps inside to run yet.`;
      }
      return "A placeholder helper with no steps inside yet.";
    }

    const seq = buildBeginnerCallableSequence(callable);
    if (seq) {
      const hasDyn = callSites.some((c) => c.status === "dynamic");
      const hasUnres = callSites.some((c) => c.status === "unresolved");
      const asyncNote = callable.isAsync ? " (runs asynchronously so it can wait for other tasks)" : "";
      if (hasDyn || hasUnres) {
        const startLead = params.length > 0
          ? `Takes ${joinNaturalList(params.slice(0, 4))}${params.length > 4 ? ", and more inputs" : ""}`
          : "Runs a sequence of steps";
        if (hasDyn && hasUnres) {
          return `${startLead} and passes them through steps chosen when the program runs or outside the files CircuitLens can see, so the final outcome cannot be known ahead of time${asyncNote}.`;
        }
        if (hasDyn) {
          return `${startLead} and passes them through steps chosen when the program runs, so the final outcome cannot be known ahead of time${asyncNote}.`;
        }
        return `${startLead} and passes them to outside steps CircuitLens cannot see, so what comes back is unknown${asyncNote}.`;
      }

      const outcomeNoun = inferMeaningfulOutcomeNoun(callable, steps);
      if (params.length > 0 && outcomeNoun && outcomeNoun.toLowerCase() !== params[0].toLowerCase()) {
        const extraParams = params.slice(1);
        let usingPart = "";
        if (extraParams.length === 1) {
          usingPart = `, using ${withIndefiniteArticle(extraParams[0])}`;
        } else if (extraParams.length > 1) {
          usingPart = `, using ${joinNaturalList(extraParams.slice(0, 3))}${extraParams.length > 3 ? ", and more" : ""}`;
        }
        return `This part appears to turn ${params[0]} into ${outcomeNoun}${usingPart}${asyncNote}.`;
      }

      const langTitle = file && file.language === "typescript" ? "TypeScript" : file && file.language === "javascript" ? "JavaScript" : file && file.language === "java" ? "Java" : file && file.language === "cpp" ? "C++" : "Python";
      const usedNames = Array.from(
        new Set(
          steps
            .filter((s) => s.call)
            .map((s) => s.call.status === "external" ? `${langTitle}'s built-in ${s.call.target}` : formatTargetWords(s.call.target))
        )
      ).slice(0, 3);
      const startPart = params.length > 0
        ? `Starts with ${joinNaturalList(params.slice(0, 4))}${params.length > 4 ? ", and more inputs" : ""}, `
        : "";
      const actionPart = usedNames.length > 0 ? `uses ${joinNaturalList(usedNames)}` : "runs its steps";
      const retPhrase = describeReturnPhraseForPurpose(callable, steps);
      const endPart = retPhrase ? `, and ${retPhrase}` : " without returning a value";
      const rawSeqSummary = `${startPart}${actionPart}${endPart}${asyncNote}.`;
      return rawSeqSummary.charAt(0).toUpperCase() + rawSeqSummary.slice(1);
    }

    const actions = [];
    const hasAdd = steps.some((s) => s.op === "add");
    const hasSub = steps.some((s) => s.op === "subtract");
    const hasMult = steps.some((s) => s.op === "multiply");
    const hasDiv = steps.some((s) => s.op === "divide");
    const hasLoop = Boolean(limits.hasLoops);
    const firstBranch = steps.find((s) => s.kind === "branch");

    if (hasLoop) actions.push("steps through items one by one");
    if (hasAdd) actions.push("adds values together");
    if (hasMult && hasSub) actions.push("multiplies and subtracts values");
    else if (hasMult) actions.push("multiplies values");
    else if (hasSub) actions.push("subtracts values");
    else if (hasDiv) actions.push("divides values");

    if (actions.length === 0 && callSites.length > 0) {
      const resolvedCalls = callSites.filter((c) => c.status === "resolved");
      if (resolvedCalls.length > 0) {
        const names = Array.from(new Set(resolvedCalls.map((c) => formatTargetWords(c.target)))).slice(0, 2);
        actions.push(`uses ${joinNaturalList(names)}`);
      } else if (callSites.some((c) => c.status === "dynamic")) {
        actions.push("runs a step chosen when the program runs");
      } else {
        actions.push(`calls ${formatTargetWords(callSites[0].target)} (outside the files CircuitLens can see)`);
      }
    }

    if (actions.length === 0 && firstBranch) {
      actions.push(`checks whether ${humanizeCondition(firstBranch.condition)}`);
    } else if (firstBranch && actions.length < 2) {
      actions.push(`checks whether ${humanizeCondition(firstBranch.condition)}`);
    }

    if (actions.length === 0 && writesFields.length > 0) {
      actions.push(`updates stored ${joinNaturalList(writesFields.slice(0, 2).map(formatReadableName))}`);
    }
    if (actions.length === 0) {
      actions.push("runs its internal steps");
    }

    const startPart = params.length > 0
      ? `Starts with ${joinNaturalList(params.slice(0, 4))}${params.length > 4 ? ", and more inputs" : ""}, `
      : "";
    const retPhrase = describeReturnPhraseForPurpose(callable, steps);
    const endPart = retPhrase ? `, and ${retPhrase}` : "";
    const asyncNote = callable.isAsync ? " (runs asynchronously so it can wait for other tasks)" : "";
    const raw = `${startPart}${actions.slice(0, 2).join(" and ")}${endPart}${asyncNote}.`;
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  function buildBeginnerOutputsSummary(callable) {
    const steps = callable.steps || [];
    const returnsList = callable.returnsList || [];
    const writesFields = callable.writesFields || [];
    const meaningfulRets = returnsList.filter((r) => r.expr && r.expr !== "None");

    if (meaningfulRets.length > 0) {
      const returnSteps = collectStepsFlat(steps).filter((s) => s.kind === "return" && s.expr && s.expr !== "None");
      const hasConditional = meaningfulRets.some((r) => r.inBranch) || returnsList.length > 1;
      const callRets = returnSteps.filter((s) => s.call);

      if (callRets.length > 0) {
        const hasDynamic = callRets.some((s) => s.call.status === "dynamic");
        const hasUnresolved = callRets.some((s) => s.call.status === "unresolved");
        if (hasDynamic || hasUnresolved) {
          const reason = hasDynamic && hasUnresolved
            ? "steps chosen when the program runs and outside calls"
            : hasDynamic
            ? "a step chosen when the program runs"
            : "an outside call";
          return `Depends on ${reason}${hasConditional ? " across different paths" : ""}, so the returned value cannot be known ahead of time.`;
        }
        if (callRets.length === 1 && callRets.length === returnSteps.length && callRets[0].call.status === "resolved") {
          const c = callRets[0].call;
          const ins = cleanStepInputs(callRets[0]);
          if (c.isClass) {
            const classPhrase = withIndefiniteArticle(formatTargetWords(c.target));
            const fromPart = ins.length > 0 ? ` created from ${joinNaturalList(ins.slice(0, 3))}` : "";
            return `Returns ${classPhrase}${fromPart}.`;
          }
          const likely = inferLikelyMeaning(c.target, ins, "");
          if (likely) {
            const cap = likely.actionThirdPerson.charAt(0).toUpperCase() + likely.actionThirdPerson.slice(1);
            return `Appears to ${likely.actionBase} and return the result.`.replace(
              "and return the result",
              "and return it"
            );
          }
          const words = formatTargetWords(c.target);
          const fromPart = ins.length > 0 ? ` using ${joinNaturalList(ins.slice(0, 3))}` : "";
          return `Returns what ${words} produces${fromPart}.`;
        }
      }

      const plainIdents = meaningfulRets.filter((r) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(r.expr));
      if (plainIdents.length === meaningfulRets.length) {
        const retNames = Array.from(new Set(plainIdents.map((r) => formatReadableName(r.expr))));
        return `Gives back ${joinNaturalList(retNames.slice(0, 3))}${hasConditional ? " (which value comes back depends on the checks above)" : ""}.`;
      }

      const allIns = [];
      const seenIn = new Set();
      for (const rs of returnSteps) {
        for (const inp of cleanStepInputs(rs)) {
          if (!seenIn.has(inp)) {
            seenIn.add(inp);
            allIns.push(inp);
          }
        }
      }
      if (allIns.length > 0) {
        return `Returns a value computed from ${joinNaturalList(allIns.slice(0, 3))}${hasConditional ? " (depending on the checks above)" : ""}.`;
      }
      return `Returns a fixed output${hasConditional ? " depending on the checks above" : ""}.`;
    }

    if (writesFields.length > 0) {
      return `Updates stored ${joinNaturalList(writesFields.map(formatReadableName))} without sending back a value.`;
    }
    return "Finishes its work without sending a value back.";
  }

  const callerIndexCache = typeof WeakMap === "function" ? new WeakMap() : null;

  function isGraphIncomplete(graph, file) {
    if (!graph) return true;
    if (graph.truncated || graph.caps?.filesTruncated || graph.caps?.defsTruncated) return true;
    if (graph.analysisProfile === "scalable-summary") return true;
    if (Array.isArray(graph.disabledLanguages) && graph.disabledLanguages.length > 0) return true;
    const statuses = [graph.pyStatus, graph.cppStatus, graph.jsStatus, graph.tsStatus, graph.javaStatus, graph.webStatus];
    if (statuses.some((st) => st && st.state && st.state !== "ready")) return true;
    const sum = graph.summary || {};
    if ((sum.parseErrors || 0) > 0 || (sum.unresolvedRefCount || 0) > 0 || (sum.dynamicRefCount || 0) > 0) return true;
    if (file) {
      const m = file.metrics || {};
      if (file.parseError || (m.unresolvedRefs || 0) > 0 || (m.dynamicRefs || 0) > 0 || (m.unresolvedImports || 0) > 0) {
        return true;
      }
    }
    return false;
  }

  function walkHierarchyCallSteps(steps, visitor) {
    for (const s of steps || []) {
      if (!s) continue;
      if (s.kind === "call") visitor(s);
      if (Array.isArray(s.steps)) walkHierarchyCallSteps(s.steps, visitor);
      if (Array.isArray(s.branches)) {
        for (const arm of s.branches) walkHierarchyCallSteps(arm?.steps, visitor);
      }
    }
  }

  function buildCallerIndex(graph) {
    if (callerIndexCache && graph && typeof graph === "object" && callerIndexCache.has(graph)) {
      return callerIndexCache.get(graph);
    }
    const byId = new Map();
    const byFallback = new Map();
    const seenExact = new Map();
    const seenLine = new Map();

    const addCallerRecord = (bucketMap, key, rec) => {
      let arr = bucketMap.get(key);
      if (!arr) {
        arr = [];
        bucketMap.set(key, arr);
      }
      const lineKey = `${key}|${rec.callerId || rec.callerName}|${rec.file}|${rec.line}`;
      if (rec.column != null) {
        const exactKey = `${lineKey}|${rec.column}`;
        if (seenExact.has(exactKey)) {
          const existing = seenExact.get(exactKey);
          if ((!existing.bindings || existing.bindings.length === 0) && rec.bindings && rec.bindings.length > 0) {
            existing.bindings = rec.bindings;
          }
          return;
        }
        const existingAtLine = seenLine.get(lineKey);
        if (existingAtLine && existingAtLine.length === 1 && existingAtLine[0].column == null) {
          const promoted = existingAtLine[0];
          seenExact.delete(`${lineKey}|`);
          promoted.column = rec.column;
          if ((!promoted.bindings || promoted.bindings.length === 0) && rec.bindings && rec.bindings.length > 0) {
            promoted.bindings = rec.bindings;
          }
          seenExact.set(exactKey, promoted);
          return;
        }
        seenExact.set(exactKey, rec);
        if (!seenLine.has(lineKey)) seenLine.set(lineKey, []);
        seenLine.get(lineKey).push(rec);
        arr.push(rec);
        return;
      }
      const existingAtLine = seenLine.get(lineKey);
      if (existingAtLine && existingAtLine.length > 0) {
        if (rec.bindings && rec.bindings.length > 0 && (!existingAtLine[0].bindings || existingAtLine[0].bindings.length === 0)) {
          existingAtLine[0].bindings = rec.bindings;
        }
        return;
      }
      const exactKey = `${lineKey}|`;
      if (seenExact.has(exactKey)) return;
      seenExact.set(exactKey, rec);
      seenLine.set(lineKey, [rec]);
      arr.push(rec);
    };

    const hDefs = graph && graph.hierarchy && Array.isArray(graph.hierarchy.definitions)
      ? graph.hierarchy.definitions
      : [];
    for (const def of hDefs) {
      if (!def || !def.id) continue;
      walkHierarchyCallSteps(def.steps, (s) => {
        if (s.status !== "resolved") return;
        const rec = {
          file: def.file,
          callerName: def.qualname || def.name,
          callerId: def.id,
          line: s.line || def.line || 1,
          column: Number.isInteger(s.column) ? s.column : null,
          bindings: Array.isArray(s.bindings) ? s.bindings : [],
        };
        if (s.targetDefId) {
          addCallerRecord(byId, s.targetDefId, rec);
        } else if (s.targetFile && (s.targetName || s.label)) {
          const cleanName = String(s.targetName || s.label).replace(/\(\)$/, "");
          addCallerRecord(byFallback, `${s.targetFile}|${cleanName}`, rec);
        }
      });
    }

    if (graph && Array.isArray(graph.files)) {
      for (const f of graph.files) {
        for (const c of f.callables || []) {
          const sites = collectCallSitesFromSteps(c.steps);
          for (const s of sites) {
            if (s.status !== "resolved") continue;
            const rec = {
              file: f.path || f.id,
              callerName: c.qualname || c.name,
              callerId: c.id,
              line: s.line || c.line || 1,
              column: Number.isInteger(s.column) ? s.column : null,
              bindings: s.bindings || [],
            };
            if (s.targetCallableId) {
              addCallerRecord(byId, s.targetCallableId, rec);
            } else if (s.targetFile && s.target) {
              const cleanName = String(s.target).replace(/\(\)$/, "");
              addCallerRecord(byFallback, `${s.targetFile}|${cleanName}`, rec);
            }
          }
        }
      }
    }

    const sortRecs = (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line || 0) - (b.line || 0) ||
      (a.column || 0) - (b.column || 0) ||
      (a.callerName < b.callerName ? -1 : a.callerName > b.callerName ? 1 : 0) ||
      (a.callerId < b.callerId ? -1 : a.callerId > b.callerId ? 1 : 0);
    for (const arr of byId.values()) arr.sort(sortRecs);
    for (const arr of byFallback.values()) arr.sort(sortRecs);

    const idx = { byId, byFallback };
    if (callerIndexCache && graph && typeof graph === "object") {
      callerIndexCache.set(graph, idx);
    }
    return idx;
  }

  function invalidateCallerIndex(graph) {
    if (callerIndexCache && graph && typeof graph === "object") {
      callerIndexCache.delete(graph);
    }
  }

  function findCallersOfCallable(graph, callableId, fileId, callableQualname) {
    if (!graph) return [];
    const idx = buildCallerIndex(graph);
    const direct = idx.byId.get(callableId);
    if (direct && direct.length > 0) return direct;
    if (!fileId || !callableQualname) return [];
    const fb = idx.byFallback.get(`${fileId}|${callableQualname}`);
    return fb || [];
  }

  function collectOutgoingCallSites(callable, graph) {
    const out = [];
    const seen = new Set();
    const seenLines = new Set();
    const hDef = graph && graph.hierarchy && Array.isArray(graph.hierarchy.definitions)
      ? graph.hierarchy.definitions.find((d) => d && d.id === callable.id)
      : null;
    if (hDef) {
      walkHierarchyCallSteps(hDef.steps, (s) => {
        const tgtName = s.targetName || String(s.label || "").replace(/\(\)$/, "");
        const rec = {
          line: s.line || callable.line || 1,
          column: Number.isInteger(s.column) ? s.column : null,
          target: tgtName,
          status: s.status || "unresolved",
          targetFile: s.targetFile || null,
          targetCallableId: s.targetDefId || null,
          targetLine: s.targetLine || null,
          targetColumn: s.targetColumn || null,
          isClass: Boolean(s.isClass),
          evidenceSource: s.evidenceSource || null,
          bindings: Array.isArray(s.bindings) ? s.bindings : [],
        };
        const tid = rec.targetCallableId || rec.target;
        const key = `${rec.line}|${rec.column || ""}|${tid}`;
        if (!seen.has(key)) {
          seen.add(key);
          seenLines.add(`${rec.line}|${tid}`);
          out.push(rec);
        }
      });
    }
    for (const c of collectCallSitesFromSteps(callable.steps)) {
      const tid = c.targetCallableId || String(c.target || "").replace(/\(\)$/, "");
      const col = Number.isInteger(c.column) ? c.column : null;
      const lineKey = `${c.line || 1}|${tid}`;
      if (col == null && seenLines.has(lineKey)) continue;
      const key = `${c.line || 1}|${col || ""}|${tid}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(c);
      }
    }
    return out;
  }

  function presentCallable(callable, file, graph, options = {}) {
    const level = normalizeLevel(options.level);
    const callers = findCallersOfCallable(graph, callable.id, file.id, callable.qualname || callable.name);
    const partialScan = isGraphIncomplete(graph, file);
    const callSites = collectOutgoingCallSites(callable, graph);
    const params = callable.params || [];
    const visibleParams = params.filter((p) => p.name !== "self" && p.name !== "cls");
    const returnsList = callable.returnsList || [];
    const limits = callable.limits || {};

    if (level === "beginner") {
      const purpose = buildBeginnerCallablePurpose(callable, file);
      const inputText =
        visibleParams.length > 0
          ? `${pluralize(visibleParams.length, "input")}: ${joinNaturalList(visibleParams.map((p) => formatReadableName(p.name)))}.`
          : callable.ownerClass
          ? `Works directly on the current ${formatReadableName(callable.ownerClass)} item (no extra inputs needed).`
          : "Does not require any inputs to be passed in.";

      const numberedSteps = (callable.steps || []).slice(0, 12).map((s, idx) => {
        const navCall = (s.call && s.call.targetCallableId ? s.call : null)
          || callSites.find((cs) => cs.line === s.line && cs.targetCallableId)
          || s.call;
        return {
          number: idx + 1,
          text: describeOpBeginner(s, { language: file && file.language }),
          evidence: `${s.target && s.expr && (s.kind === "assign" || s.kind === "attr_write") ? `${s.target} = ${s.expr}` : s.expr || s.condition || s.iterExpr || s.name || s.kind} · line ${s.line}`,
          filePath: file.path,
          line: s.line,
          targetCallableId: navCall?.targetCallableId || null,
          targetFile: navCall?.targetFile || null,
          targetLine: navCall?.targetLine || null,
          targetColumn: navCall?.targetColumn || null,
        };
      });

      const outputText = buildBeginnerOutputsSummary(callable);

      const nextParts = [];
      if (callers.length > 0) {
        const callerLabels = Array.from(new Set(callers.map((c) => formatTargetWords(c.callerName))));
        const callerText = callerLabels.length <= 3
          ? joinNaturalList(callerLabels)
          : `${joinNaturalList(callerLabels.slice(0, 2))}, and ${callerLabels.length - 2} more`;
        nextParts.push(`Called by ${callerText}.`);
      } else {
        nextParts.push(
          partialScan
            ? "No direct callers observed in the traced calls (this scan or call resolution is partial)."
            : "No direct callers observed in the traced static/provider calls (runtime or dynamic callers are not ruled out)."
        );
      }
      const resolvedOut = callSites.find((c) => c.status === "resolved" && c.targetCallableId);
      if (resolvedOut) {
        nextParts.push(`You can also inspect ${formatTargetWords(resolvedOut.target)} next.`);
      }
      if ((limits.dynamicCount || 0) > 0 || (limits.unresolvedCount || 0) > 0) {
        nextParts.push("Some calls here depend on what happens when the program runs or on outside code, so CircuitLens stops before guessing them.");
      }

      return {
        level,
        purpose,
        inputsSummary: inputText,
        numberedSteps,
        outputsSummary: outputText,
        nextSummary: nextParts.join(" "),
        callers,
        callSites,
      };
    }

    if (level === "developer") {
      const isJs = file && (file.language === "javascript" || file.language === "typescript");
      const isJava = file && file.language === "java";
      const paramSig = params.map((p) => (p.default ? `${p.name}=${p.default}` : p.name)).join(", ");
      const sig = isJava
        ? callable.signature || `${callable.qualname}(${paramSig})`
        : isJs
        ? `${callable.isAsync ? "async " : ""}${callable.kind === "method" ? "" : "function "}${callable.qualname}(${paramSig})`
        : `${callable.isAsync ? "async def " : "def "}${callable.qualname}(${paramSig})${callable.returns ? ` -> ${callable.returns}` : ""}`;
      const resolvedCalls = callSites.filter((c) => c.status === "resolved");
      const externalCalls = callSites.filter((c) => c.status === "external");
      const boundaryCalls = callSites.filter((c) => c.status === "dynamic" || c.status === "unresolved");

      const numberedSteps = (callable.steps || []).slice(0, 16).map((s, idx) => {
        const navCall = (s.call && s.call.targetCallableId ? s.call : null)
          || callSites.find((cs) => cs.line === s.line && cs.targetCallableId)
          || s.call;
        return {
          number: idx + 1,
          text: describeOpDeveloper(s),
          evidence: `${file.path}:${s.line}`,
          filePath: file.path,
          line: s.line,
          targetCallableId: navCall?.targetCallableId || null,
          targetFile: navCall?.targetFile || null,
          targetLine: navCall?.targetLine || null,
          targetColumn: navCall?.targetColumn || null,
        };
      });

      const editPoints = [];
      if (visibleParams.length > 0) editPoints.push({ label: "Signature / inputs", line: callable.line });
      const firstBranch = (callable.steps || []).find((s) => s.kind === "branch" || s.kind === "loop");
      if (firstBranch) editPoints.push({ label: "Control flow", line: firstBranch.line });
      if (returnsList.length > 0) editPoints.push({ label: "Return value", line: returnsList[0].line });
      if (editPoints.length === 0) editPoints.push({ label: "Body", line: callable.line });

      return {
        level,
        purpose: `${sig} (${file.path}:L${callable.line}–L${callable.endLine})${callable.docstring ? ` — ${callable.docstring}` : ""}`,
        inputsSummary: `Params: (${paramSig || "none"})${(callable.readsGlobals || []).length ? ` · Reads module symbols: ${callable.readsGlobals.join(", ")}` : ""}${(callable.readsFields || []).length ? ` · Reads self: ${callable.readsFields.join(", ")}` : ""}`,
        numberedSteps,
        outputsSummary:
          returnsList.length > 0
            ? `Returns: ${returnsList.map((r) => `${r.expr} (L${r.line})`).join("; ")}`
            : (callable.writesFields || []).length > 0
            ? `Mutates ${(file && (file.language === "javascript" || file.language === "typescript" || file.language === "java")) ? "this" : "self"} fields: ${callable.writesFields.map((f) => `${(file && (file.language === "javascript" || file.language === "typescript" || file.language === "java")) ? "this" : "self"}.${f}`).join(", ")}`
            : `Implicit ${(file && (file.language === "javascript" || file.language === "typescript")) ? "undefined" : (file && file.language === "java") ? "void" : "None"} return`,
        collaboratorsSummary: [
          callers.length
            ? `Callers (${callers.length} site${callers.length === 1 ? "" : "s"}): ${callers.slice(0, 6).map((c) => `${c.callerName} (${c.file}:${c.line}${c.column ? `:${c.column}` : ""})`).join(", ")}${callers.length > 6 ? `, +${callers.length - 6} more` : ""}`
            : partialScan
            ? "Callers: none observed in traced calls (scan or resolution is partial)"
            : "Callers: none observed in traced static/provider calls",
          resolvedCalls.length ? `Calls: ${Array.from(new Set(resolvedCalls.map((c) => c.target))).slice(0, 5).join(", ")}` : "",
          resolvedCalls.some((c) => c.evidenceSource)
            ? `VS Code reconciled: ${Array.from(new Set(resolvedCalls.filter((c) => c.evidenceSource).map((c) => `${c.target} (${c.evidenceSource})`))).slice(0, 5).join(", ")}`
            : "",
          externalCalls.length ? `Stdlib/builtins: ${Array.from(new Set(externalCalls.map((c) => c.target))).slice(0, 5).join(", ")}` : "",
          boundaryCalls.length ? `Unresolved/Dynamic: ${boundaryCalls.map((c) => `${c.target} (L${c.line})`).slice(0, 4).join(", ")}` : "",
        ].filter(Boolean),
        editPoints,
        nextSummary: editPoints.map((e) => `${e.label} at L${e.line}`).join(" · "),
        callers,
        callSites,
      };
    }

    const numberedSteps = (callable.steps || []).slice(0, 24).map((s, idx) => ({
      number: idx + 1,
      text: describeOpExpert(s),
      evidence: `${callable.id} · ${file.path}:${s.line}${s.endLine && s.endLine !== s.line ? `-${s.endLine}` : ""}`,
      filePath: file.path,
      line: s.line,
      targetCallableId: s.call?.targetCallableId || null,
      targetFile: s.call?.targetFile || null,
    }));

    const bindingsSummary = callSites.slice(0, 8).map((c) => {
      const b = c.bindings && c.bindings.length ? `(${c.bindings.join(", ")})` : "()";
      const srcNote = c.evidenceSource ? ` · ${c.evidenceSource}` : "";
      return `L${c.line}: ${c.target}${b} [${c.status}${srcNote}]`;
    });

    const branches = (callable.steps || []).filter((s) => s.kind === "branch");
    return {
      level,
      purpose: `id=${callable.id} · kind=${callable.kind}${callable.isAsync ? " (async)" : ""} · range=${file.path}:${callable.line}-${callable.endLine}`,
      inputsSummary: `params=[${params.map((p) => `${p.name}${p.annotation ? `: ${p.annotation}` : ""}${p.default ? ` = ${p.default}` : ""}`).join(", ")}] · globals=[${(callable.readsGlobals || []).join(", ")}] · self.reads=[${(callable.readsFields || []).join(", ")}]`,
      numberedSteps,
      outputsSummary: `returns=[${returnsList.map((r) => `L${r.line}:${r.expr}[${r.inBranch ? "possible" : "direct"}]`).join("; ") || ((file && (file.language === "javascript" || file.language === "typescript")) ? "implicit undefined" : (file && file.language === "java") ? "void" : "implicit None")}] · ${(file && (file.language === "javascript" || file.language === "typescript" || file.language === "java")) ? "this" : "self"}.writes=[${(callable.writesFields || []).join(", ")}]`,
      bindingsSummary,
      branchesSummary: branches.map((b) => `L${b.line}: if (${b.condition}) -> ${b.hasElse ? "2 branches (possible)" : "1 branch + fallthrough (possible)"}`),
      limitsSummary: `unresolved=${limits.unresolvedCount || 0}, dynamic=${limits.dynamicCount || 0}, ops=${(callable.steps || []).length}/${limits.totalTopOps || (callable.steps || []).length}${limits.stepsTruncated ? " (truncated)" : ""}`,
      nextSummary: `Inspect ${callSites.length} call site(s); ${callers.length} observed direct incoming site(s)${partialScan ? " (partial scan)" : ""}.`,
      callers,
      callSites,
    };
  }

  function radicalInverse(index, base) {
    let inv = 0;
    let f = 1 / base;
    let n = index >>> 0;
    while (n > 0) {
      inv += (n % base) * f;
      n = Math.floor(n / base);
      f /= base;
    }
    return inv;
  }

  function radicalInverse2(index) {
    let inv = 0;
    let f = 0.5;
    let n = index >>> 0;
    while (n > 0) {
      if (n & 1) inv += f;
      n >>= 1;
      f *= 0.5;
    }
    return inv;
  }

  function srgbHexToOklab(hex) {
    const r8 = parseInt(hex.slice(1, 3), 16);
    const g8 = parseInt(hex.slice(3, 5), 16);
    const b8 = parseInt(hex.slice(5, 7), 16);
    const dec = (c) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const r = dec(r8);
    const g = dec(g8);
    const b = dec(b8);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    const b_ = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
    return {
      L,
      a,
      b: b_,
      C: Math.hypot(a, b_),
      H: ((Math.atan2(b_, a) * 180) / Math.PI + 360) % 360,
    };
  }

  const DIAG_ERROR_HEX = "#ea7676";
  const DIAG_WARN_HEX = "#e0ae52";
  const DIAG_ERROR_OKLAB = srgbHexToOklab(DIAG_ERROR_HEX);
  const DIAG_WARN_OKLAB = srgbHexToOklab(DIAG_WARN_HEX);
  const MIN_DIAG_ERR_DIST = 0.22;
  const MIN_DIAG_WRN_DIST = 0.14;

  function oklabDistance(c1, c2) {
    return Math.hypot((c1.L - c2.L) * 1.4, c1.a - c2.a, c1.b - c2.b);
  }

  function oklchToLinearRgb(L, C, hDeg) {
    const h = (hDeg * Math.PI) / 180;
    const a = C * Math.cos(h);
    const b = C * Math.sin(h);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    return [
      +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    ];
  }

  function inSrgbGamut(rgb) {
    return (
      rgb[0] >= -1e-6 && rgb[0] <= 1 + 1e-6 &&
      rgb[1] >= -1e-6 && rgb[1] <= 1 + 1e-6 &&
      rgb[2] >= -1e-6 && rgb[2] <= 1 + 1e-6
    );
  }

  function oklchToSrgbHex(L, C, hDeg) {
    let rgb = oklchToLinearRgb(L, C, hDeg);
    let usedC = C;
    if (!inSrgbGamut(rgb)) {
      let lo = 0;
      let hi = C;
      for (let i = 0; i < 12; i += 1) {
        const mid = (lo + hi) * 0.5;
        if (inSrgbGamut(oklchToLinearRgb(L, mid, hDeg))) lo = mid;
        else hi = mid;
      }
      usedC = lo;
      rgb = oklchToLinearRgb(L, lo, hDeg);
    }
    const enc = (c) => {
      const clamped = Math.max(0, Math.min(1, c));
      return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    };
    const r = Math.round(enc(rgb[0]) * 255);
    const g = Math.round(enc(rgb[1]) * 255);
    const b = Math.round(enc(rgb[2]) * 255);
    const hex = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
    const hRad = (hDeg * Math.PI) / 180;
    return {
      hex,
      L,
      C: usedC,
      H: hDeg,
      a: usedC * Math.cos(hRad),
      b: usedC * Math.sin(hRad),
    };
  }

  // Full 360-degree bisection starting at 150 deg (first 4: 150, 330, 240, 60; next 4: 195, 15, 285, 105)
  const FULL_WHEEL_START_HUE = 150;

  function avoidDiagnosticLookalike(cand) {
    if (
      oklabDistance(cand, DIAG_ERROR_OKLAB) >= MIN_DIAG_ERR_DIST &&
      oklabDistance(cand, DIAG_WARN_OKLAB) >= MIN_DIAG_WRN_DIST
    ) {
      return cand;
    }
    const pastelL = Math.min(0.92, 0.89 + Math.max(0, cand.L - 0.64) * 0.12);
    const pastelC = Math.min(cand.C, 0.045 + cand.C * 0.2);
    return oklchToSrgbHex(pastelL, pastelC, cand.H);
  }

  function candidateSourceColorAtSlot(slotIdx) {
    const idx = Math.max(0, slotIdx | 0);
    const h = (FULL_WHEEL_START_HUE + radicalInverse2(idx) * 360) % 360;
    const l = idx < 8 ? 0.78 : 0.64 + radicalInverse(idx, 3) * 0.24;
    const c = idx < 8 ? 0.1 : 0.06 + radicalInverse(idx, 5) * 0.07;
    return avoidDiagnosticLookalike(oklchToSrgbHex(l, c, h));
  }

  function siblingGroupPrefix(id) {
    const s = String(id || "");
    const slashIdx = s.lastIndexOf("/");
    if (slashIdx >= 0) return s.slice(0, slashIdx);
    const colonIdx = s.indexOf(":");
    return colonIdx >= 0 ? s.slice(0, colonIdx) : "";
  }

  /**
   * Assign deterministic, unique sRGB colors per graph/file view in near-linear O(N log N + E) time.
   * Uses full 360-degree OKLCH base-2 radical inverse bisection:
   * - First 8 assigned colors follow exact ordered wheel bisection (0, 180, 90, 270, 45, 225, 135, 315)
   *   with pastel lightness adjustment near diagnostic error/warning swatches.
   * - Remaining colors use bounded neighbor-aware lookahead with 3D Halton (H, L, C) and bounded retries.
   */
  function assignGraphSourceColors(sourceIds, edges = []) {
    const uniqueSet = new Set();
    for (const id of sourceIds || []) {
      if (id !== undefined && id !== null && id !== "") uniqueSet.add(String(id));
    }
    const sortedIds = Array.from(uniqueSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const adj = new Map();
    for (const id of sortedIds) adj.set(id, []);
    for (const e of edges || []) {
      if (!e || !e.source || !e.target || e.source === e.target) continue;
      if (adj.has(e.source) && adj.has(e.target)) {
        adj.get(e.source).push(e.target);
        adj.get(e.target).push(e.source);
      }
    }
    for (const [id, list] of adj.entries()) {
      if (list.length > 1) {
        const dedup = Array.from(new Set(list)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        adj.set(id, dedup.length > 16 ? dedup.slice(0, 16) : dedup);
      }
    }

    const WINDOW = 12;
    let nextSlot = 0;
    const pool = [];
    const usedHex = new Set([DIAG_ERROR_HEX, DIAG_WARN_HEX]);

    const nextUniqueCandidate = () => {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const slot = nextSlot;
        nextSlot += 1;
        let cand = candidateSourceColorAtSlot(slot);
        if (usedHex.has(cand.hex)) {
          let resolved = null;
          for (let step = 1; step <= 16; step += 1) {
            const altL = Math.max(0.60, Math.min(0.92, cand.L + ((step % 5) - 2) * 0.025));
            const altC = Math.max(0.06, Math.min(0.20, cand.C + (Math.floor(step / 5) - 1) * 0.028));
            const alt = avoidDiagnosticLookalike(oklchToSrgbHex(altL, altC, cand.H));
            if (!usedHex.has(alt.hex)) {
              resolved = alt;
              break;
            }
          }
          if (!resolved) continue;
          cand = resolved;
        }
        usedHex.add(cand.hex);
        return { ...cand, slot };
      }
      const fallback = candidateSourceColorAtSlot(nextSlot);
      usedHex.add(fallback.hex);
      return { ...fallback, slot: nextSlot++ };
    };

    const colorById = new Map();
    const slotById = new Map();
    const metaById = new Map();
    let prevColor = null;
    let prev2Color = null;
    let prevPrefix = null;

    // Assign first 8 strictly in exact 360-degree radical-inverse bisection order
    const directCount = Math.min(8, sortedIds.length);
    for (let idx = 0; idx < directCount; idx += 1) {
      const id = sortedIds[idx];
      const chosen = nextUniqueCandidate();
      const prefix = siblingGroupPrefix(id);
      colorById.set(id, chosen.hex);
      slotById.set(id, chosen.slot);
      metaById.set(id, chosen);
      prev2Color = prevPrefix === prefix ? prevColor : null;
      prevColor = chosen;
      prevPrefix = prefix;
    }

    const remaining = sortedIds.length - directCount;
    const initialPoolSize = Math.min(WINDOW, Math.max(0, remaining));
    for (let i = 0; i < initialPoolSize; i += 1) {
      pool.push(nextUniqueCandidate());
    }

    for (let idx = directCount; idx < sortedIds.length; idx += 1) {
      const id = sortedIds[idx];
      const prefix = siblingGroupPrefix(id);
      const refColors = [];
      if (prevColor) refColors.push(prevColor);
      if (prev2Color && prevPrefix === prefix) refColors.push(prev2Color);
      const neighbors = adj.get(id) || [];
      for (let ni = 0; ni < neighbors.length; ni += 1) {
        const nc = metaById.get(neighbors[ni]);
        if (nc) refColors.push(nc);
      }

      let bestIdx = 0;
      if (refColors.length > 0 && pool.length > 1) {
        let bestScore = -1;
        for (let i = 0; i < pool.length; i += 1) {
          const c = pool[i];
          let minD = Infinity;
          for (let j = 0; j < refColors.length; j += 1) {
            const nc = refColors[j];
            const d = oklabDistance(c, nc);
            if (d < minD) minD = d;
          }
          const score = minD - i * 0.004;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
      }

      const chosen = pool.splice(bestIdx, 1)[0];
      if (pool.length < WINDOW && idx + pool.length + 1 < sortedIds.length) {
        pool.push(nextUniqueCandidate());
      }
      colorById.set(id, chosen.hex);
      slotById.set(id, chosen.slot);
      metaById.set(id, chosen);
      prev2Color = prevPrefix === prefix ? prevColor : null;
      prevColor = chosen;
      prevPrefix = prefix;
    }

    return { colorById, slotById, metaById };
  }

  return {
    EXPERIENCE_LEVELS,
    LEVEL_LABELS,
    pluralize,
    isVagueIdentifier,
    formatReadableName,
    formatTargetWords,
    joinNaturalList,
    buildBeginnerCallableSequence,
    describeOpBeginner,
    describeOpDeveloper,
    describeOpExpert,
    collectCallSitesFromSteps,
    invalidateCallerIndex,
    findCallersOfCallable,
    presentCallable,
    radicalInverse2,
    srgbHexToOklab,
    oklabDistance,
    oklchToSrgbHex,
    candidateSourceColorAtSlot,
    assignGraphSourceColors,
  };
});
