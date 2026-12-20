import type { SlackWorker } from "../sdk/index.ts";

type JsTokenKind = "ident" | "string" | "number" | "regex" | "punct";

interface JsToken {
  kind: JsTokenKind;
  value: string;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "of",
  "new",
  "await",
  "yield",
  "else",
  "do",
]);

const STATEMENT_START_KEYWORDS = new Set([
  "var",
  "let",
  "const",
  "function",
  "class",
  "export",
  "import",
  "return",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "throw",
]);

const HANDLER_ENV_PARAM_INDEX: ReadonlyArray<[keyof SlackWorker, number]> = [
  ["init", 0],
  ["shutdown", 0],
  ["slack", 1],
  ["timer", 1],
  ["scheduled", 1],
  ["fetch", 1],
];

const UNICODE_ID_START = /\p{ID_Start}/u;
const UNICODE_ID_CONT = /[\p{ID_Continue}\u200C\u200D]/u;

function isJsIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 0x80 && UNICODE_ID_START.test(ch);
}

function isJsIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 0x80 && UNICODE_ID_CONT.test(ch);
}

function readJsUnicodeEscape(code: string, idx: number): { char: string; nextIdx: number } | null {
  if (code[idx] !== "\\" || code[idx + 1] !== "u") return null;
  if (code[idx + 2] === "{") {
    const end = code.indexOf("}", idx + 3);
    if (end < 0) return null;
    const hex = code.slice(idx + 3, end);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    const cp = Number.parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp > 0x10ffff) return null;
    return { char: String.fromCodePoint(cp), nextIdx: end + 1 };
  }
  const hex = code.slice(idx + 2, idx + 6);
  if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: idx + 6 };
}

function readCodePointAt(code: string, idx: number): { char: string; nextIdx: number } {
  const cp = code.codePointAt(idx)!;
  const char = String.fromCodePoint(cp);
  return { char, nextIdx: idx + char.length };
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isOpenBrace(tok: JsToken): boolean {
  return tok.kind === "punct" && (tok.value === "{" || tok.value === "${");
}

function canPrecedeRegex(prev: JsToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "number" || prev.kind === "string" || prev.kind === "regex") return false;
  return (
    prev.value !== ")" &&
    prev.value !== "]" &&
    prev.value !== "++" &&
    prev.value !== "--"
  );
}

/**
 * Tokenizes JavaScript source while skipping comments, strings, template literal text
 * (retaining `${...}` expression tokens), and regular-expression literals.
 */
export function tokenizeJs(code: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = code.length;
  let i = 0;
  const templateBraceDepths: number[] = [];
  const parenStartsControlCondition: boolean[] = [];
  let braceDepth = 0;
  let lastClosedControlParen = false;

  const push = (kind: JsTokenKind, value: string): void => {
    tokens.push({ kind, value });
    lastClosedControlParen = false;
  };

  const scanTemplateChunk = (isTemplateStart: boolean): void => {
    let content = "";
    while (i < len) {
      if (code[i] === "\\") {
        if (isTemplateStart && i + 1 < len) {
          content += code[i + 1]!;
        }
        i += 2;
        continue;
      }
      if (code[i] === "`") {
        i++;
        push("string", isTemplateStart ? content : "");
        return;
      }
      if (code[i] === "$" && code[i + 1] === "{") {
        i += 2;
        braceDepth++;
        templateBraceDepths.push(braceDepth);
        push("punct", "${");
        return;
      }
      if (isTemplateStart) {
        content += code[i]!;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }

    // Regular expression literal vs division operator
    if (ch === "/") {
      const prev = tokens[tokens.length - 1];
      if (lastClosedControlParen || canPrecedeRegex(prev)) {
        i++;
        let inClass = false;
        while (i < len) {
          const rc = code[i]!;
          if (rc === "\\") {
            i += 2;
            continue;
          }
          if (rc === "[") {
            inClass = true;
            i++;
            continue;
          }
          if (rc === "]") {
            inClass = false;
            i++;
            continue;
          }
          if (rc === "/" && !inClass) {
            i++;
            while (i < len && isJsIdentChar(code[i]!)) i++;
            break;
          }
          if (rc === "\n") break;
          i++;
        }
        push("regex", "/re/");
        continue;
      }
      i++;
      push("punct", "/");
      continue;
    }

    // Template literal
    if (ch === "`") {
      i++;
      scanTemplateChunk(true);
      continue;
    }

    // Braces (with template `${...}` resumption)
    if (ch === "{") {
      braceDepth++;
      i++;
      push("punct", "{");
      continue;
    }
    if (ch === "}") {
      i++;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        braceDepth--;
        push("punct", "}");
        scanTemplateChunk(false);
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      push("punct", "}");
      continue;
    }

    // Parentheses (track `if (...)`, `while (...)`, `for (...)`, `with (...)` for regex disambiguation)
    if (ch === "(") {
      const prev = tokens[tokens.length - 1];
      const isControl =
        prev?.kind === "ident" &&
        (prev.value === "if" ||
          prev.value === "while" ||
          prev.value === "for" ||
          prev.value === "with");
      parenStartsControlCondition.push(isControl);
      i++;
      push("punct", "(");
      continue;
    }
    if (ch === ")") {
      const wasControl = parenStartsControlCondition.pop() ?? false;
      i++;
      push("punct", ")");
      lastClosedControlParen = wasControl;
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i + 1;
      i++;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) break;
        i++;
      }
      const content = code.slice(start, i);
      if (i < len) i++;
      push("string", content);
      continue;
    }

    // Number literal
    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < len && (isJsIdentChar(code[i]!) || code[i] === ".")) i++;
      push("number", code.slice(start, i));
      continue;
    }

    // Identifier (including private `#field`, Unicode identifiers, and `\uXXXX` / `\u{XXXXX}` escapes)
    const isPrivateIdent = ch === "#";
    const identStartIdx = isPrivateIdent ? i + 1 : i;
    const firstUnit =
      identStartIdx < len
        ? code[identStartIdx] === "\\"
          ? readJsUnicodeEscape(code, identStartIdx)
          : readCodePointAt(code, identStartIdx)
        : null;
    if (firstUnit && isJsIdentStart(firstUnit.char)) {
      let ident = (isPrivateIdent ? "#" : "") + firstUnit.char;
      i = firstUnit.nextIdx;
      while (i < len) {
        const nextUnit =
          code[i] === "\\" ? readJsUnicodeEscape(code, i) : readCodePointAt(code, i);
        if (!nextUnit || !isJsIdentChar(nextUnit.char)) break;
        ident += nextUnit.char;
        i = nextUnit.nextIdx;
      }
      push("ident", ident);
      continue;
    }

    // Multi-char punctuators
    const three = code.slice(i, i + 3);
    if (three === "..." || three === "===" || three === "!==") {
      push("punct", three);
      i += 3;
      continue;
    }
    const two = code.slice(i, i + 2);
    if (
      two === "?." ||
      two === "=>" ||
      two === "++" ||
      two === "--" ||
      two === "==" ||
      two === "!=" ||
      two === "&&" ||
      two === "||" ||
      two === "??"
    ) {
      push("punct", two);
      i += 2;
      continue;
    }

    i++;
    push("punct", ch);
  }

  return tokens;
}

function findMatchingClose(tokens: JsToken[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (open === "{" ? isOpenBrace(t) : t.kind === "punct" && t.value === open) {
      depth++;
    } else if (t.kind === "punct" && t.value === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Finds the exclusive end index of an expression-bodied arrow function starting at `startIdx`. */
function findArrowExpressionEnd(tokens: JsToken[], startIdx: number): number {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (
      isOpenBrace(t) ||
      (t.kind === "punct" && (t.value === "(" || t.value === "["))
    ) {
      depth++;
      continue;
    }
    if (t.kind === "punct" && (t.value === "}" || t.value === ")" || t.value === "]")) {
      if (depth === 0) return i;
      depth--;
      continue;
    }
    if (depth === 0) {
      if (t.kind === "punct" && (t.value === ";" || t.value === ",")) {
        return i;
      }
      if (i > startIdx && t.kind === "ident" && STATEMENT_START_KEYWORDS.has(t.value)) {
        return i;
      }
    }
  }
  return tokens.length;
}

function splitTopLevelParams(paramTokens: JsToken[]): JsToken[][] {
  const params: JsToken[][] = [];
  let current: JsToken[] = [];
  let depth = 0;
  for (const tok of paramTokens) {
    if (
      isOpenBrace(tok) ||
      (tok.kind === "punct" && (tok.value === "(" || tok.value === "["))
    ) {
      depth++;
    } else if (
      tok.kind === "punct" &&
      (tok.value === ")" || tok.value === "]" || tok.value === "}")
    ) {
      depth--;
    } else if (tok.kind === "punct" && tok.value === "," && depth === 0) {
      params.push(current);
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) params.push(current);
  return params;
}

function inspectObjectPatternForProp(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  propName: string,
): { matched: boolean; boundAlias?: string; nestedObjectRange?: [number, number]; restAlias?: string } {
  let depth = 0;
  let expectingKey = true;
  let restAlias: string | undefined;

  for (let i = startIdx + 1; i < endIdx; i++) {
    const tok = tokens[i]!;
    if (
      isOpenBrace(tok) ||
      (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))
    ) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
      depth--;
      continue;
    }
    if (depth > 0) continue;

    if (tok.kind === "punct" && tok.value === ",") {
      expectingKey = true;
      continue;
    }
    if (!expectingKey) continue;

    if (tok.kind === "punct" && tok.value === "...") {
      const next = tokens[i + 1];
      if (next?.kind === "ident") {
        restAlias = next.value;
      }
      expectingKey = false;
      continue;
    }

    if ((tok.kind === "ident" || tok.kind === "string") && tok.value === propName) {
      const next = tokens[i + 1];
      if (!next || (next.kind === "punct" && (next.value === "," || next.value === "}" || next.value === "="))) {
        return { matched: true, boundAlias: propName };
      }
      if (next.kind === "punct" && next.value === ":") {
        const rhs = tokens[i + 2];
        if (rhs?.kind === "ident") {
          return { matched: true, boundAlias: rhs.value };
        }
        if (rhs?.kind === "punct" && rhs.value === "{") {
          const closeNested = findMatchingClose(tokens, i + 2, "{", "}");
          if (closeNested > i + 2) {
            return { matched: true, nestedObjectRange: [i + 2, closeNested] };
          }
        }
        return { matched: true };
      }
    }
    expectingKey = false;
  }

  return { matched: false, restAlias };
}

function inspectObjectPattern(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
): { bindsDb: boolean; restAlias?: string } {
  const res = inspectObjectPatternForProp(tokens, startIdx, endIdx, "db");
  return { bindsDb: res.matched, restAlias: res.restAlias };
}

/** Collects all identifier names bound by a parameter list (including destructuring patterns). */
function collectBoundIdentifiers(params: JsToken[][]): Set<string> {
  const names = new Set<string>();
  for (const param of params) {
    let depth = 0;
    for (let i = 0; i < param.length; i++) {
      const tok = param[i]!;
      // Stop at default initializer `= expr` at depth 0, or skip nested default initializers
      // inside destructuring patterns up to the next `,` / `}` / `]` at the same nesting depth.
      if (tok.kind === "punct" && tok.value === "=") {
        if (depth === 0) break;
        let innerDepth = 0;
        let j = i + 1;
        while (j < param.length) {
          const t = param[j]!;
          if (isOpenBrace(t) || (t.kind === "punct" && (t.value === "[" || t.value === "("))) {
            innerDepth++;
          } else if (t.kind === "punct" && (t.value === "}" || t.value === "]" || t.value === ")")) {
            if (innerDepth === 0) break;
            innerDepth--;
          } else if (innerDepth === 0 && t.kind === "punct" && t.value === ",") {
            break;
          }
          j++;
        }
        i = j - 1;
        continue;
      }
      if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))) {
        depth++;
        continue;
      }
      if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
        depth--;
        continue;
      }
      if (tok.kind === "ident") {
        // In `{ key: local }`, `key` is a property name, not a bound identifier.
        if (param[i + 1]?.kind === "punct" && param[i + 1]?.value === ":") continue;
        names.add(tok.value);
      }
    }
  }
  return names;
}

/**
 * Returns true if an object literal `{ ... }` spreads an environment alias at top level
 * (e.g. `{ ...env }`, `{ a: 1, ...env }`, or `{ ...opts.env }`) and does NOT overwrite `.db`
 * with a later explicit property (e.g. `{ ...env, db: ev.db }`).
 */
function hasSpreadAliasInObjectLiteral(
  objTokens: JsToken[],
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
): boolean {
  if (objTokens.length < 4 || objTokens[0]?.kind !== "punct" || objTokens[0]?.value !== "{") {
    return false;
  }
  const closeIdx = findMatchingClose(objTokens, 0, "{", "}");
  if (closeIdx !== objTokens.length - 1) return false;

  let hasEffectiveEnvDb = false;
  let depth = 0;
  let expectingKey = true;
  for (let i = 1; i < closeIdx; i++) {
    const tok = objTokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
      depth--;
      continue;
    }
    if (depth > 0) continue;

    if (tok.kind === "punct" && tok.value === ",") {
      expectingKey = true;
      continue;
    }
    if (!expectingKey) continue;

    if (tok.kind === "punct" && tok.value === "...") {
      const target = objTokens[i + 1];
      if (target?.kind === "ident") {
        const after = objTokens[i + 2];
        const isDirect =
          !after || (after.kind === "punct" && (after.value === "," || after.value === "}"));
        if (isDirect && aliases.has(target.value)) {
          hasEffectiveEnvDb = true;
        } else if (wrapped.has(target.value)) {
          const chain = matchWrappedMemberChain(objTokens, i + 2, closeIdx, wrapped.get(target.value)!);
          if (chain?.kind === "alias") {
            const afterProp = objTokens[chain.nextIdx];
            if (
              !afterProp ||
              (afterProp.kind === "punct" && (afterProp.value === "," || afterProp.value === "}"))
            ) {
              hasEffectiveEnvDb = true;
            }
          }
        }
      }
      expectingKey = false;
      continue;
    }

    // Check if an explicit `db` property (`db: ...`, `"db": ...`, `["db"]: ...`, or shorthand `db`)
    // overrides a preceding spread of `env`.
    if (
      (tok.kind === "ident" || tok.kind === "string") &&
      tok.value === "db"
    ) {
      hasEffectiveEnvDb = false;
    } else if (
      tok.kind === "punct" &&
      tok.value === "[" &&
      objTokens[i + 1]?.kind === "string" &&
      objTokens[i + 1]?.value === "db" &&
      objTokens[i + 2]?.kind === "punct" &&
      objTokens[i + 2]?.value === "]"
    ) {
      hasEffectiveEnvDb = false;
    }
    expectingKey = false;
  }
  return hasEffectiveEnvDb;
}

const WRAPPED_PATH_SEP = "\0";

function addWrappedPath(
  wrapped: Map<string, Set<string>>,
  name: string,
  path: string,
): boolean {
  let set = wrapped.get(name);
  if (!set) {
    set = new Set();
    wrapped.set(name, set);
  }
  if (set.has(path)) return false;
  set.add(path);
  return true;
}

function matchWrappedPath(
  tokens: JsToken[],
  startIdx: number,
  limit: number,
  path: string,
  constStrings?: Map<string, string | null>,
): { nextIdx: number } | null {
  const segments = path.split(WRAPPED_PATH_SEP);
  let cur = startIdx;
  for (const seg of segments) {
    const access = matchMemberAccess(tokens, cur, limit, constStrings);
    if (!access || access.prop !== seg) return null;
    cur = access.nextIdx;
  }
  return { nextIdx: cur };
}

function matchWrappedMemberChain(
  tokens: JsToken[],
  startIdx: number,
  limit: number,
  paths: Set<string>,
  constStrings?: Map<string, string | null>,
):
  | { kind: "alias"; nextIdx: number }
  | { kind: "wrapped"; remainingPaths: string[]; nextIdx: number }
  | null {
  let cur = startIdx;
  let candidates = [...paths].map((p) => p.split(WRAPPED_PATH_SEP));
  let matchedSegments = 0;

  while (cur < limit) {
    const access = matchMemberAccess(tokens, cur, limit, constStrings);
    if (!access) break;
    const nextCandidates: string[][] = [];
    for (const segs of candidates) {
      if (segs[0] === access.prop) {
        if (segs.length === 1) {
          return { kind: "alias", nextIdx: access.nextIdx };
        }
        nextCandidates.push(segs.slice(1));
      }
    }
    if (nextCandidates.length === 0) break;
    candidates = nextCandidates;
    matchedSegments++;
    cur = access.nextIdx;
  }

  if (matchedSegments === 0) return null;
  return {
    kind: "wrapped",
    remainingPaths: candidates.map((segs) => segs.join(WRAPPED_PATH_SEP)),
    nextIdx: cur,
  };
}

function bindObjectPatternWrappedPath(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  path: string,
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
): { bindsDb: boolean; changed: boolean } {
  const sepIdx = path.indexOf(WRAPPED_PATH_SEP);
  const firstProp = sepIdx >= 0 ? path.slice(0, sepIdx) : path;
  const restPath = sepIdx >= 0 ? path.slice(sepIdx + 1) : "";
  const res = inspectObjectPatternForProp(tokens, startIdx, endIdx, firstProp);
  let changed = false;

  if (!restPath) {
    if (res.nestedObjectRange) {
      const inner = inspectObjectPattern(
        tokens,
        res.nestedObjectRange[0],
        res.nestedObjectRange[1],
      );
      if (inner.bindsDb) return { bindsDb: true, changed: false };
      if (inner.restAlias && !aliases.has(inner.restAlias)) {
        aliases.add(inner.restAlias);
        changed = true;
      }
    } else if (res.boundAlias) {
      if (!aliases.has(res.boundAlias)) {
        aliases.add(res.boundAlias);
        changed = true;
      }
    } else if (res.restAlias) {
      if (addWrappedPath(wrapped, res.restAlias, path)) {
        changed = true;
      }
    }
    return { bindsDb: false, changed };
  }

  if (res.nestedObjectRange) {
    return bindObjectPatternWrappedPath(
      tokens,
      res.nestedObjectRange[0],
      res.nestedObjectRange[1],
      restPath,
      aliases,
      wrapped,
    );
  }
  if (res.boundAlias) {
    if (addWrappedPath(wrapped, res.boundAlias, restPath)) {
      changed = true;
    }
  } else if (res.restAlias) {
    if (addWrappedPath(wrapped, res.restAlias, path)) {
      changed = true;
    }
  }
  return { bindsDb: false, changed };
}

function exprResolvesToEnvAlias(
  exprTokens: JsToken[],
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  constStrings?: Map<string, string | null>,
): boolean {
  if (exprTokens.length === 0) return false;
  if (exprTokens.length === 1 && exprTokens[0]!.kind === "ident") {
    return aliases.has(exprTokens[0]!.value);
  }
  if (exprTokens.length >= 3 && exprTokens[0]!.kind === "ident" && wrapped.has(exprTokens[0]!.value)) {
    const chain = matchWrappedMemberChain(
      exprTokens,
      1,
      exprTokens.length,
      wrapped.get(exprTokens[0]!.value)!,
      constStrings,
    );
    if (chain?.kind === "alias" && chain.nextIdx === exprTokens.length) {
      return true;
    }
  }
  return hasSpreadAliasInObjectLiteral(exprTokens, aliases, wrapped);
}

function findWrappedAliasPropsInArrayArg(
  arrTokens: JsToken[],
  aliases: Set<string>,
  wrapped?: Map<string, Set<string>>,
  constStrings?: Map<string, string | null>,
  nestDepth = 0,
): string[] {
  if (
    nestDepth > 8 ||
    arrTokens.length < 2 ||
    arrTokens[0]?.kind !== "punct" ||
    arrTokens[0]?.value !== "["
  ) {
    return [];
  }
  const closeIdx = findMatchingClose(arrTokens, 0, "[", "]");
  if (closeIdx !== arrTokens.length - 1) return [];

  const elems = splitTopLevelParams(arrTokens.slice(1, closeIdx));
  const props: string[] = [];
  for (let idx = 0; idx < elems.length; idx++) {
    const elem = elems[idx]!;
    if (elem.length === 0) continue;
    if (exprResolvesToEnvAlias(elem, aliases, wrapped ?? new Map(), constStrings)) {
      props.push(String(idx));
    } else if (elem.length === 1 && elem[0]!.kind === "ident" && wrapped?.has(elem[0]!.value)) {
      for (const subPath of wrapped.get(elem[0]!.value)!) {
        props.push(`${idx}${WRAPPED_PATH_SEP}${subPath}`);
      }
    } else if (
      elem.length >= 3 &&
      elem[0]!.kind === "ident" &&
      wrapped?.has(elem[0]!.value)
    ) {
      const chain = matchWrappedMemberChain(
        elem,
        1,
        elem.length,
        wrapped.get(elem[0]!.value)!,
        constStrings,
      );
      if (chain?.kind === "wrapped" && chain.nextIdx === elem.length) {
        for (const rem of chain.remainingPaths) {
          props.push(`${idx}${WRAPPED_PATH_SEP}${rem}`);
        }
      }
    } else if (elem[0]!.kind === "punct" && elem[0]!.value === "{") {
      for (const subPath of findWrappedAliasPropsInObjectArg(
        elem,
        aliases,
        wrapped,
        constStrings,
        nestDepth + 1,
      )) {
        props.push(`${idx}${WRAPPED_PATH_SEP}${subPath}`);
      }
    } else if (elem[0]!.kind === "punct" && elem[0]!.value === "[") {
      for (const subPath of findWrappedAliasPropsInArrayArg(
        elem,
        aliases,
        wrapped,
        constStrings,
        nestDepth + 1,
      )) {
        props.push(`${idx}${WRAPPED_PATH_SEP}${subPath}`);
      }
    }
  }
  return props;
}

function bindArrayPatternWrappedPaths(
  patternTokens: JsToken[],
  startIdx: number,
  endIdx: number,
  paths: Iterable<string>,
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
): { bindsDb: boolean; changed: boolean } {
  const elems = splitTopLevelParams(patternTokens.slice(startIdx + 1, endIdx));
  let changed = false;
  for (const path of paths) {
    const sepIdx = path.indexOf(WRAPPED_PATH_SEP);
    const firstSeg = sepIdx >= 0 ? path.slice(0, sepIdx) : path;
    const restPath = sepIdx >= 0 ? path.slice(sepIdx + 1) : "";
    const targetIdx = Number(firstSeg);
    if (!Number.isInteger(targetIdx) || targetIdx < 0) continue;

    // Handle rest element `[a, ...rest]` if it precedes or covers `targetIdx`.
    let matchedRest = false;
    for (let elemIdx = 0; elemIdx <= targetIdx && elemIdx < elems.length; elemIdx++) {
      const el = elems[elemIdx]!;
      if (el[0]?.kind === "punct" && el[0]?.value === "..." && el[1]?.kind === "ident") {
        const restOffset = String(targetIdx - elemIdx);
        const mappedPath = restPath ? `${restOffset}${WRAPPED_PATH_SEP}${restPath}` : restOffset;
        if (addWrappedPath(wrapped, el[1]!.value, mappedPath)) {
          changed = true;
        }
        matchedRest = true;
        break;
      }
    }
    if (matchedRest) continue;

    const elem = elems[targetIdx];
    if (!elem || elem.length === 0) continue;
    const firstTok = elem[0]!;
    if (!restPath) {
      if (firstTok.kind === "ident") {
        if (!aliases.has(firstTok.value)) {
          aliases.add(firstTok.value);
          changed = true;
        }
      } else if (firstTok.kind === "punct" && firstTok.value === "{") {
        const closeObj = findMatchingClose(elem, 0, "{", "}");
        if (closeObj > 0) {
          const inspected = inspectObjectPattern(elem, 0, closeObj);
          if (inspected.bindsDb) return { bindsDb: true, changed: false };
          if (inspected.restAlias && !aliases.has(inspected.restAlias)) {
            aliases.add(inspected.restAlias);
            changed = true;
          }
        }
      }
    } else {
      if (firstTok.kind === "ident") {
        if (addWrappedPath(wrapped, firstTok.value, restPath)) {
          changed = true;
        }
      } else if (firstTok.kind === "punct" && firstTok.value === "{") {
        const closeObj = findMatchingClose(elem, 0, "{", "}");
        if (closeObj > 0) {
          const bound = bindObjectPatternWrappedPath(
            elem,
            0,
            closeObj,
            restPath,
            aliases,
            wrapped,
          );
          if (bound.bindsDb) return { bindsDb: true, changed: false };
          if (bound.changed) changed = true;
        }
      } else if (firstTok.kind === "punct" && firstTok.value === "[") {
        const closeArr = findMatchingClose(elem, 0, "[", "]");
        if (closeArr > 0) {
          const bound = bindArrayPatternWrappedPaths(
            elem,
            0,
            closeArr,
            [restPath],
            aliases,
            wrapped,
          );
          if (bound.bindsDb) return { bindsDb: true, changed: false };
          if (bound.changed) changed = true;
        }
      }
    }
  }
  return { bindsDb: false, changed };
}

/**
 * Inspects an object-literal expression `{ env }`, `{ ctx: env }`, `{ worker: { env } }`,
 * or `{ ctx: opts.env }` and returns all property paths (joined by `\0`) whose value is
 * one of `aliases` or a wrapped env property.
 */
function findWrappedAliasPropsInObjectArg(
  argTokens: JsToken[],
  aliases: Set<string>,
  wrapped?: Map<string, Set<string>>,
  constStrings?: Map<string, string | null>,
  nestDepth = 0,
): string[] {
  if (
    nestDepth > 8 ||
    argTokens.length < 3 ||
    argTokens[0]?.kind !== "punct" ||
    argTokens[0]?.value !== "{"
  ) {
    return [];
  }
  const closeIdx = findMatchingClose(argTokens, 0, "{", "}");
  if (closeIdx !== argTokens.length - 1) return [];

  const props: string[] = [];
  let depth = 0;
  let expectingKey = true;

  for (let i = 1; i < closeIdx; i++) {
    const tok = argTokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
      depth--;
      continue;
    }
    if (depth > 0) continue;

    if (tok.kind === "punct" && tok.value === ",") {
      expectingKey = true;
      continue;
    }
    if (!expectingKey) continue;

    if (tok.kind === "ident" || tok.kind === "string") {
      const next = argTokens[i + 1];
      const isEndOfProp = (t: JsToken | undefined): boolean =>
        !t || (t.kind === "punct" && (t.value === "," || t.value === "}"));
      // Shorthand `{ env }` or `{ opts }`
      if (tok.kind === "ident" && isEndOfProp(next)) {
        if (aliases.has(tok.value)) {
          props.push(tok.value);
        } else if (wrapped?.has(tok.value)) {
          for (const subPath of wrapped.get(tok.value)!) {
            props.push(`${tok.value}${WRAPPED_PATH_SEP}${subPath}`);
          }
        }
      } else if (next?.kind === "punct" && next.value === ":") {
        const val = argTokens[i + 2];
        const afterVal = argTokens[i + 3];
        if (val?.kind === "ident" && isEndOfProp(afterVal)) {
          if (aliases.has(val.value)) {
            props.push(tok.value);
          } else if (wrapped?.has(val.value)) {
            for (const subPath of wrapped.get(val.value)!) {
              props.push(`${tok.value}${WRAPPED_PATH_SEP}${subPath}`);
            }
          }
        } else if (val?.kind === "ident" && wrapped?.has(val.value)) {
          const chain = matchWrappedMemberChain(
            argTokens,
            i + 3,
            closeIdx,
            wrapped.get(val.value)!,
            constStrings,
          );
          if (chain && isEndOfProp(argTokens[chain.nextIdx])) {
            if (chain.kind === "alias") {
              props.push(tok.value);
            } else {
              for (const rem of chain.remainingPaths) {
                props.push(`${tok.value}${WRAPPED_PATH_SEP}${rem}`);
              }
            }
          }
        } else if (val?.kind === "punct" && val.value === "{") {
          const closeNested = findMatchingClose(argTokens, i + 2, "{", "}");
          if (closeNested > i + 2 && closeNested < closeIdx && isEndOfProp(argTokens[closeNested + 1])) {
            const nestedSlice = argTokens.slice(i + 2, closeNested + 1);
            if (hasSpreadAliasInObjectLiteral(nestedSlice, aliases, wrapped ?? new Map())) {
              props.push(tok.value);
            }
            const nestedProps = findWrappedAliasPropsInObjectArg(
              nestedSlice,
              aliases,
              wrapped,
              constStrings,
              nestDepth + 1,
            );
            for (const subPath of nestedProps) {
              props.push(`${tok.value}${WRAPPED_PATH_SEP}${subPath}`);
            }
          }
        } else if (val?.kind === "punct" && val.value === "[") {
          const closeNested = findMatchingClose(argTokens, i + 2, "[", "]");
          if (closeNested > i + 2 && closeNested < closeIdx && isEndOfProp(argTokens[closeNested + 1])) {
            const nestedSlice = argTokens.slice(i + 2, closeNested + 1);
            const nestedProps = findWrappedAliasPropsInArrayArg(
              nestedSlice,
              aliases,
              wrapped,
              constStrings,
              nestDepth + 1,
            );
            for (const subPath of nestedProps) {
              props.push(`${tok.value}${WRAPPED_PATH_SEP}${subPath}`);
            }
          }
        }
      }
    }
    expectingKey = false;
  }

  return props;
}

const NON_METHOD_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
  "function",
]);

function tryParseNestedFunction(tokens: JsToken[], i: number, limit: number): ParsedFunction | null {
  const tok = tokens[i]!;
  // `function(...) { ... }` or `async function(...) { ... }`
  if (tok.kind === "ident" && tok.value === "function") {
    const parsed = parseFunctionTokens(tokens, i);
    return parsed && parsed.bodyEnd <= limit ? parsed : null;
  }
  if (tok.kind === "ident" && tok.value === "async") {
    const next = tokens[i + 1];
    if (
      (next?.kind === "ident" && next.value === "function") ||
      (next?.kind === "ident" && tokens[i + 2]?.kind === "punct" && tokens[i + 2]?.value === "=>") ||
      (next?.kind === "punct" && next.value === "(")
    ) {
      const parsed = parseFunctionTokens(tokens, i);
      return parsed && parsed.bodyEnd <= limit ? parsed : null;
    }
    // Nested `async methodName(...) { ... }` inside object/class literal
    if (
      next?.kind === "ident" &&
      !NON_METHOD_KEYWORDS.has(next.value) &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2]?.value === "("
    ) {
      const closeParen = findMatchingClose(tokens, i + 2, "(", ")");
      if (
        closeParen > i + 2 &&
        closeParen + 1 < limit &&
        tokens[closeParen + 1]?.kind === "punct" &&
        tokens[closeParen + 1]?.value === "{"
      ) {
        const parsed = parseFunctionTokens(tokens, i);
        return parsed && parsed.bodyEnd <= limit ? parsed : null;
      }
    }
  }
  // Nested shorthand method `methodName(...) { ... }` inside object/class literal
  if (
    tok.kind === "ident" &&
    !NON_METHOD_KEYWORDS.has(tok.value) &&
    tokens[i + 1]?.kind === "punct" &&
    tokens[i + 1]?.value === "("
  ) {
    const prev = tokens[i - 1];
    const isMethodPosition =
      !prev ||
      (prev.kind === "punct" &&
        (prev.value === "{" || prev.value === "," || prev.value === ";" || prev.value === "}")) ||
      (prev.kind === "ident" &&
        (prev.value === "static" || prev.value === "get" || prev.value === "set"));
    if (isMethodPosition) {
      const closeParen = findMatchingClose(tokens, i + 1, "(", ")");
      if (
        closeParen > i + 1 &&
        closeParen + 1 < limit &&
        tokens[closeParen + 1]?.kind === "punct" &&
        tokens[closeParen + 1]?.value === "{"
      ) {
        const parsed = parseFunctionTokens(tokens, i);
        return parsed && parsed.bodyEnd <= limit ? parsed : null;
      }
    }
  }
  // Single-param arrow: `x => ...`
  if (tok.kind === "ident" && tokens[i + 1]?.kind === "punct" && tokens[i + 1]?.value === "=>") {
    const parsed = parseFunctionTokens(tokens, i);
    return parsed && parsed.bodyEnd <= limit ? parsed : null;
  }
  // Parenthesized arrow: `(...) => ...`
  if (tok.kind === "punct" && tok.value === "(") {
    const closeParen = findMatchingClose(tokens, i, "(", ")");
    if (
      closeParen > i &&
      closeParen + 1 < limit &&
      tokens[closeParen + 1]?.kind === "punct" &&
      tokens[closeParen + 1]?.value === "=>"
    ) {
      const parsed = parseFunctionTokens(tokens, i);
      return parsed && parsed.bodyEnd <= limit ? parsed : null;
    }
  }
  return null;
}

interface ParsedFunction {
  params: JsToken[][];
  bodyStart: number;
  bodyEnd: number;
  tokens: JsToken[];
  isArrow: boolean;
}

function parseFunctionTokens(tokens: JsToken[], startIdx = 0): ParsedFunction | null {
  let i = startIdx;
  if (tokens[i]?.kind === "ident" && tokens[i]?.value === "async") i++;
  if (tokens[i]?.kind === "ident" && tokens[i]?.value === "function") {
    i++;
    if (tokens[i]?.kind === "punct" && tokens[i]?.value === "*") i++;
    if (tokens[i]?.kind === "ident") i++;
  } else if (
    tokens[i]?.kind === "punct" &&
    tokens[i]?.value === "["
  ) {
    // Computed method shorthand: `async ["slack"](ev, env) { ... }` or `[NAME](ev, env) { ... }`
    const closeBracket = findMatchingClose(tokens, i, "[", "]");
    if (
      closeBracket > i &&
      tokens[closeBracket + 1]?.kind === "punct" &&
      tokens[closeBracket + 1]?.value === "("
    ) {
      i = closeBracket + 1;
    } else {
      return null;
    }
  } else if (
    tokens[i]?.kind === "ident" &&
    tokens[i + 1]?.kind === "punct" &&
    tokens[i + 1]?.value === "("
  ) {
    // Object/class method shorthand: `save(env) { ... }`
    i++;
  } else if (
    tokens[i]?.kind === "ident" &&
    tokens[i + 1]?.kind === "punct" &&
    tokens[i + 1]?.value === "=>"
  ) {
    // Single-parameter arrow function: `env => ...`
    const bodyStart = i + 2;
    let bodyEnd: number;
    if (tokens[bodyStart]?.kind === "punct" && tokens[bodyStart]?.value === "{") {
      const closeBrace = findMatchingClose(tokens, bodyStart, "{", "}");
      bodyEnd = closeBrace >= 0 ? closeBrace + 1 : tokens.length;
    } else {
      bodyEnd = findArrowExpressionEnd(tokens, bodyStart);
    }
    return {
      params: [[tokens[i]!]],
      bodyStart,
      bodyEnd,
      tokens,
      isArrow: true,
    };
  }

  if (tokens[i]?.kind !== "punct" || tokens[i]?.value !== "(") return null;
  const closeParen = findMatchingClose(tokens, i, "(", ")");
  if (closeParen < 0) return null;

  const params = splitTopLevelParams(tokens.slice(i + 1, closeParen));
  let bodyStart = closeParen + 1;
  let isArrow = false;
  if (tokens[bodyStart]?.kind === "punct" && tokens[bodyStart]?.value === "=>") {
    isArrow = true;
    bodyStart++;
  }
  let bodyEnd: number;
  if (tokens[bodyStart]?.kind === "punct" && tokens[bodyStart]?.value === "{") {
    const closeBrace = findMatchingClose(tokens, bodyStart, "{", "}");
    bodyEnd = closeBrace >= 0 ? closeBrace + 1 : tokens.length;
  } else if (isArrow) {
    bodyEnd = findArrowExpressionEnd(tokens, bodyStart);
  } else {
    return null;
  }

  return { params, bodyStart, bodyEnd, tokens, isArrow };
}

interface BundleFunctionIndex {
  byName: Map<string, ParsedFunction>;
  byQualifiedName: Map<string, ParsedFunction>;
  byMethodName: Map<string, ParsedFunction[]>;
  classMethods: Map<string, Array<{ name: string; fn: ParsedFunction }>>;
  constStrings: Map<string, string | null>;
}

interface RetainedEnvBindings {
  aliases: Set<string>;
  wrapped: Map<string, Set<string>>;
}

function mergeConstString(
  map: Map<string, string | null>,
  name: string,
  value: string | null,
): boolean {
  if (!map.has(name)) {
    map.set(name, value);
    return true;
  }
  const existing = map.get(name)!;
  if (existing === null || existing === value) return false;
  map.set(name, null);
  return true;
}

function addMethodEntry(
  index: BundleFunctionIndex,
  ownerName: string | null,
  methodName: string,
  fn: ParsedFunction,
  isClass = false,
): void {
  if (ownerName) {
    index.byQualifiedName.set(`${ownerName}.${methodName}`, fn);
    if (isClass) {
      let methods = index.classMethods.get(ownerName);
      if (!methods) {
        methods = [];
        index.classMethods.set(ownerName, methods);
      }
      methods.push({ name: methodName, fn });
    }
  }
  let list = index.byMethodName.get(methodName);
  if (!list) {
    list = [];
    index.byMethodName.set(methodName, list);
  }
  list.push(fn);
}

interface FunctionAliasEntry {
  alias: string;
  target: string;
  qualifiedOwner?: string;
}

function indexObjectOrClassMethods(
  tokens: JsToken[],
  braceStart: number,
  braceEnd: number,
  ownerName: string | null,
  index: BundleFunctionIndex,
  isClass = false,
  fnAliases?: FunctionAliasEntry[],
): void {
  let depth = 0;
  for (let i = braceStart + 1; i < braceEnd; i++) {
    const tok = tokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "(" || tok.value === "["))) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === ")" || tok.value === "]")) {
      depth--;
      continue;
    }
    if (depth !== 0) continue;

    // `async method(...) { ... }` or `method(...) { ... }`
    let cursor = i;
    if (tok.kind === "ident" && (tok.value === "static" || tok.value === "async")) {
      cursor++;
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "async") {
        cursor++;
      }
    }
    const nameTok = tokens[cursor];
    if (!nameTok || nameTok.kind !== "ident") continue;

    // Shorthand method: `save(env) { ... }`
    if (tokens[cursor + 1]?.kind === "punct" && tokens[cursor + 1]?.value === "(") {
      const parsed = parseFunctionTokens(tokens, i);
      if (parsed) {
        addMethodEntry(index, ownerName, nameTok.value, parsed, isClass);
        i = parsed.bodyEnd - 1;
      }
      continue;
    }

    // Object property function or helper alias: `save: (env) => ...`, `save: function(env) { ... }`, or `save: helperFn`
    if (
      cursor === i &&
      tokens[cursor + 1]?.kind === "punct" &&
      tokens[cursor + 1]?.value === ":"
    ) {
      const parsed = parseFunctionTokens(tokens, cursor + 2);
      if (parsed) {
        addMethodEntry(index, ownerName, nameTok.value, parsed, isClass);
        i = parsed.bodyEnd - 1;
      } else if (fnAliases && !isClass) {
        const rhs = tokens[cursor + 2];
        const afterRhs = tokens[cursor + 3];
        if (
          rhs?.kind === "ident" &&
          (!afterRhs || (afterRhs.kind === "punct" && (afterRhs.value === "," || afterRhs.value === "}")))
        ) {
          fnAliases.push({
            alias: nameTok.value,
            target: rhs.value,
            qualifiedOwner: ownerName ?? undefined,
          });
        }
      }
      continue;
    }

    // Object property shorthand `{ helperFn }`
    if (
      fnAliases &&
      !isClass &&
      cursor === i &&
      (!tokens[cursor + 1] ||
        (tokens[cursor + 1]?.kind === "punct" &&
          (tokens[cursor + 1]?.value === "," || tokens[cursor + 1]?.value === "}")))
    ) {
      fnAliases.push({
        alias: nameTok.value,
        target: nameTok.value,
        qualifiedOwner: ownerName ?? undefined,
      });
    }
  }
}

function indexBundleFunctions(bundleCode: string): BundleFunctionIndex {
  const tokens = tokenizeJs(bundleCode);
  const index: BundleFunctionIndex = {
    byName: new Map(),
    byQualifiedName: new Map(),
    byMethodName: new Map(),
    classMethods: new Map(),
    constStrings: new Map(),
  };
  const fnAliases: FunctionAliasEntry[] = [];
  const NON_FN_ALIAS_IDENTS = new Set([
    "true",
    "false",
    "null",
    "undefined",
    "new",
    "await",
    "function",
    "async",
    "class",
    "this",
    "super",
    "typeof",
    "void",
    "delete",
  ]);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    // `function name(...) { ... }` or `async function name(...) { ... }`
    if (tok.kind === "ident" && tok.value === "function") {
      let nameIdx = i + 1;
      if (tokens[nameIdx]?.kind === "punct" && tokens[nameIdx]?.value === "*") nameIdx++;
      const nameTok = tokens[nameIdx];
      if (nameTok?.kind === "ident") {
        const parsed = parseFunctionTokens(tokens, i);
        if (parsed) {
          index.byName.set(nameTok.value, parsed);
        }
      }
      continue;
    }

    // `class Name { method(...) { ... } }`
    if (tok.kind === "ident" && tok.value === "class") {
      const nameTok = tokens[i + 1];
      let braceIdx = i + 1;
      while (braceIdx < tokens.length && !(tokens[braceIdx]?.kind === "punct" && tokens[braceIdx]?.value === "{")) {
        braceIdx++;
      }
      if (braceIdx < tokens.length) {
        const closeBrace = findMatchingClose(tokens, braceIdx, "{", "}");
        if (closeBrace > braceIdx) {
          indexObjectOrClassMethods(
            tokens,
            braceIdx,
            closeBrace,
            nameTok?.kind === "ident" ? nameTok.value : null,
            index,
            true,
          );
        }
      }
      continue;
    }

    // `const/let/var name = ...`
    if (
      tok.kind === "ident" &&
      (tok.value === "const" || tok.value === "let" || tok.value === "var")
    ) {
      const nameTok = tokens[i + 1];
      const eqTok = tokens[i + 2];
      if (nameTok?.kind === "ident" && eqTok?.kind === "punct" && eqTok.value === "=") {
        const rhsTok = tokens[i + 3];
        if (
          rhsTok?.kind === "string" &&
          (!tokens[i + 4] ||
            (tokens[i + 4]?.kind === "punct" &&
              (tokens[i + 4]?.value === ";" || tokens[i + 4]?.value === ",")))
        ) {
          mergeConstString(index.constStrings, nameTok.value, rhsTok.value);
          continue;
        }
        if (rhsTok?.kind === "ident" && rhsTok.value === "class") {
          let braceIdx = i + 4;
          while (
            braceIdx < tokens.length &&
            !(tokens[braceIdx]?.kind === "punct" && tokens[braceIdx]?.value === "{")
          ) {
            braceIdx++;
          }
          if (braceIdx < tokens.length) {
            const closeBrace = findMatchingClose(tokens, braceIdx, "{", "}");
            if (closeBrace > braceIdx) {
              indexObjectOrClassMethods(tokens, braceIdx, closeBrace, nameTok.value, index, true);
            }
          }
          continue;
        }
        if (rhsTok?.kind === "punct" && rhsTok.value === "{") {
          const closeBrace = findMatchingClose(tokens, i + 3, "{", "}");
          if (closeBrace > i + 3) {
            indexObjectOrClassMethods(tokens, i + 3, closeBrace, nameTok.value, index, false, fnAliases);
          }
          continue;
        }
        const parsed = parseFunctionTokens(tokens, i + 3);
        if (parsed) {
          index.byName.set(nameTok.value, parsed);
          continue;
        }
        if (rhsTok?.kind === "ident" && !NON_FN_ALIAS_IDENTS.has(rhsTok.value)) {
          const afterRhs = tokens[i + 4];
          if (
            afterRhs?.kind === "punct" &&
            afterRhs.value === "." &&
            tokens[i + 5]?.kind === "ident" &&
            !(tokens[i + 6]?.kind === "punct" && tokens[i + 6]?.value === "(")
          ) {
            fnAliases.push({
              alias: nameTok.value,
              target: `${rhsTok.value}.${tokens[i + 5]!.value}`,
            });
          } else if (
            !(
              afterRhs?.kind === "punct" &&
              (afterRhs.value === "(" ||
                afterRhs.value === "=>" ||
                afterRhs.value === "." ||
                afterRhs.value === "?." ||
                afterRhs.value === "[")
            )
          ) {
            fnAliases.push({ alias: nameTok.value, target: rhsTok.value });
          }
        }
      }
      continue;
    }

    // Plain reassignment `setup = migrate` or `setup = helper.migrate`
    if (
      tok.kind === "ident" &&
      i + 2 < tokens.length &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "=" &&
      tokens[i + 2]?.kind === "ident" &&
      !NON_FN_ALIAS_IDENTS.has(tokens[i + 2]!.value)
    ) {
      const prev = tokens[i - 1];
      const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      if (!isPropAssign) {
        const rhsTok = tokens[i + 2]!;
        const afterRhs = tokens[i + 3];
        if (
          afterRhs?.kind === "punct" &&
          afterRhs.value === "." &&
          tokens[i + 4]?.kind === "ident" &&
          !(tokens[i + 5]?.kind === "punct" && tokens[i + 5]?.value === "(")
        ) {
          fnAliases.push({ alias: tok.value, target: `${rhsTok.value}.${tokens[i + 4]!.value}` });
        } else if (
          !(
            afterRhs?.kind === "punct" &&
            (afterRhs.value === "(" ||
              afterRhs.value === "=>" ||
              afterRhs.value === "." ||
              afterRhs.value === "?." ||
              afterRhs.value === "[")
          )
        ) {
          fnAliases.push({ alias: tok.value, target: rhsTok.value });
        }
      }
    }
  }

  // Resolve transitive function aliases (e.g. `const setup = migrate; const run = setup;`).
  let resolvedAny = true;
  let aliasPasses = 0;
  while (resolvedAny && aliasPasses++ < 16) {
    resolvedAny = false;
    for (const entry of fnAliases) {
      const targetFn = index.byName.get(entry.target) ?? index.byQualifiedName.get(entry.target);
      if (!targetFn) continue;
      if (entry.qualifiedOwner) {
        const qKey = `${entry.qualifiedOwner}.${entry.alias}`;
        if (!index.byQualifiedName.has(qKey)) {
          addMethodEntry(index, entry.qualifiedOwner, entry.alias, targetFn, false);
          resolvedAny = true;
        }
      } else if (!index.byName.has(entry.alias)) {
        index.byName.set(entry.alias, targetFn);
        resolvedAny = true;
      }
    }
  }
  return index;
}

function evalConstStringExpr(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  constStrings?: Map<string, string | null>,
): string | null {
  while (
    startIdx < endIdx &&
    tokens[startIdx]?.kind === "punct" &&
    tokens[startIdx]?.value === "(" &&
    findMatchingClose(tokens, startIdx, "(", ")") === endIdx - 1
  ) {
    startIdx++;
    endIdx--;
  }
  if (startIdx >= endIdx) return null;
  let result = "";
  let expectAtom = true;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    if (expectAtom) {
      if (tok.kind === "punct" && tok.value === "(") {
        const close = findMatchingClose(tokens, i, "(", ")");
        if (close <= i + 1 || close >= endIdx) return null;
        const inner = evalConstStringExpr(tokens, i + 1, close, constStrings);
        if (inner === null) return null;
        result += inner;
        i = close;
      } else if (tok.kind === "string" || tok.kind === "number") {
        result += tok.value;
      } else if (tok.kind === "ident" && constStrings) {
        const val = constStrings.get(tok.value);
        if (val === undefined || val === null) return null;
        result += val;
      } else {
        return null;
      }
      expectAtom = false;
    } else {
      if (tok.kind === "punct" && tok.value === "+") {
        expectAtom = true;
      } else {
        return null;
      }
    }
  }
  return expectAtom ? null : result;
}

function matchMemberAccess(
  tokens: JsToken[],
  idx: number,
  limit: number,
  constStrings?: Map<string, string | null>,
): { prop: string; nextIdx: number } | null {
  if (idx >= limit) return null;
  const t0 = tokens[idx];
  if (!t0 || t0.kind !== "punct") return null;
  // `.prop` or `?.prop`
  if (
    (t0.value === "." || t0.value === "?.") &&
    idx + 1 < limit &&
    tokens[idx + 1]?.kind === "ident"
  ) {
    return { prop: tokens[idx + 1]!.value, nextIdx: idx + 2 };
  }
  // `["prop"]`, `['d' + 'b']`, or `[CONST_KEY]`
  if (t0.value === "[") {
    const closeBracket = findMatchingClose(tokens, idx, "[", "]");
    if (closeBracket > idx + 1 && closeBracket < limit) {
      const key = evalConstStringExpr(tokens, idx + 1, closeBracket, constStrings);
      if (key !== null) {
        return { prop: key, nextIdx: closeBracket + 1 };
      }
    }
  }
  // `?.["prop"]`, `?.['d' + 'b']`, or `?.[CONST_KEY]`
  if (
    t0.value === "?." &&
    idx + 1 < limit &&
    tokens[idx + 1]?.kind === "punct" &&
    tokens[idx + 1]?.value === "["
  ) {
    const closeBracket = findMatchingClose(tokens, idx + 1, "[", "]");
    if (closeBracket > idx + 2 && closeBracket < limit) {
      const key = evalConstStringExpr(tokens, idx + 2, closeBracket, constStrings);
      if (key !== null) {
        return { prop: key, nextIdx: closeBracket + 1 };
      }
    }
  }
  return null;
}

function filterShadowedEnv(
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  shadowed: Set<string>,
): { innerAliases: Set<string>; innerWrapped: Map<string, Set<string>> } {
  const innerAliases = new Set<string>();
  for (const a of aliases) {
    if (!shadowed.has(a)) innerAliases.add(a);
  }
  const innerWrapped = new Map<string, Set<string>>();
  for (const [k, props] of wrapped) {
    if (!shadowed.has(k)) innerWrapped.set(k, new Set(props));
  }
  return { innerAliases, innerWrapped };
}

function shadowsAnyEnv(
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  shadowed: Set<string>,
): boolean {
  for (const name of shadowed) {
    if (aliases.has(name) || wrapped.has(name)) return true;
  }
  return false;
}

function collectDeclaratorBindings(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  out: Set<string>,
): number {
  let i = startIdx;
  while (i < endIdx) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && (tok.value === ";" || tok.value === ")")) {
      return i;
    }
    if (tok.kind === "ident" && (tok.value === "of" || tok.value === "in")) {
      return i;
    }
    if (tok.kind === "ident") {
      out.add(tok.value);
      i++;
    } else if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
      const close = findMatchingClose(tokens, i, tok.value, tok.value === "{" ? "}" : "]");
      if (close < 0 || close >= endIdx) return endIdx;
      for (const id of collectBoundIdentifiers([tokens.slice(i, close + 1)])) {
        out.add(id);
      }
      i = close + 1;
    } else {
      return i;
    }

    // Skip optional initializer `= <expr>` up to `,`, `;`, `of`, `in`, or `endIdx`.
    if (i < endIdx && tokens[i]?.kind === "punct" && tokens[i]?.value === "=") {
      i++;
      let depthParen = 0;
      let depthBrace = 0;
      let depthBracket = 0;
      while (i < endIdx) {
        const t = tokens[i]!;
        if (t.kind === "punct") {
          if (t.value === "(") depthParen++;
          else if (t.value === ")") {
            if (depthParen === 0) break;
            depthParen--;
          } else if (t.value === "{") depthBrace++;
          else if (t.value === "}") {
            if (depthBrace === 0) break;
            depthBrace--;
          } else if (t.value === "[") depthBracket++;
          else if (t.value === "]") {
            if (depthBracket === 0) break;
            depthBracket--;
          } else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
            if (t.value === "," || t.value === ";") break;
          }
        }
        i++;
      }
    }

    if (i < endIdx && tokens[i]?.kind === "punct" && tokens[i]?.value === ",") {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function findSingleStatementEnd(tokens: JsToken[], startIdx: number, bodyEnd: number): number {
  if (startIdx >= bodyEnd) return bodyEnd;
  const first = tokens[startIdx]!;
  if (first.kind === "punct" && first.value === "{") {
    const close = findMatchingClose(tokens, startIdx, "{", "}");
    return close > startIdx && close < bodyEnd ? close + 1 : bodyEnd;
  }
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  for (let i = startIdx; i < bodyEnd; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.value === "(") depthParen++;
      else if (t.value === ")") {
        if (depthParen > 0) depthParen--;
      } else if (t.value === "{") depthBrace++;
      else if (t.value === "}") {
        if (depthBrace > 0) {
          depthBrace--;
          if (depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
            return i + 1;
          }
        } else {
          return i;
        }
      } else if (t.value === "[") depthBracket++;
      else if (t.value === "]") {
        if (depthBracket > 0) depthBracket--;
      } else if (t.value === ";" && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        return i + 1;
      }
    }
  }
  return bodyEnd;
}

interface ScopedBlockParse {
  shadowed: Set<string>;
  unshadowedRanges: Array<[number, number]>;
  scopedRanges: Array<[number, number]>;
  endIdx: number;
  forOfBinding?: {
    lhsTokens: JsToken[];
    rhsStart: number;
    rhsEnd: number;
  };
}

function tryParseForLoopScope(
  tokens: JsToken[],
  idx: number,
  bodyEnd: number,
): ScopedBlockParse | null {
  const tok = tokens[idx];
  if (!tok || tok.kind !== "ident" || tok.value !== "for") return null;
  let p = idx + 1;
  if (p < bodyEnd && tokens[p]?.kind === "ident" && tokens[p]?.value === "await") p++;
  if (p >= bodyEnd || tokens[p]?.kind !== "punct" || tokens[p]?.value !== "(") return null;
  const closeParen = findMatchingClose(tokens, p, "(", ")");
  if (closeParen < 0 || closeParen >= bodyEnd) return null;

  const declTok = tokens[p + 1];
  if (!declTok || declTok.kind !== "ident" || (declTok.value !== "const" && declTok.value !== "let")) {
    return null;
  }
  const shadowed = new Set<string>();
  const afterDecl = collectDeclaratorBindings(tokens, p + 2, closeParen, shadowed);
  if (shadowed.size === 0) return null;

  const bodyStart = closeParen + 1;
  const stmtEnd = findSingleStatementEnd(tokens, bodyStart, bodyEnd);
  const unshadowedRanges: Array<[number, number]> = [];
  const scopedRanges: Array<[number, number]> = [];

  let forOfBinding: ScopedBlockParse["forOfBinding"];
  const sepTok = tokens[afterDecl];
  if (sepTok?.kind === "ident" && (sepTok.value === "of" || sepTok.value === "in")) {
    // `for (const env of <expr>)`: inspect `<expr>` under shadowed scope if it doesn't collide,
    // or outer scope? Wait: in JS `<expr>` cannot read outer shadowed binding if it's in TDZ,
    // while `for (const item of await env.db.all())` keeps `env` in `innerAliases` anyway!
    scopedRanges.push([afterDecl + 1, closeParen]);
    if (sepTok.value === "of") {
      forOfBinding = {
        lhsTokens: tokens.slice(p + 2, afterDecl),
        rhsStart: afterDecl + 1,
        rhsEnd: closeParen,
      };
    }
  } else {
    // 3-part `for (let x = init; cond; update)`: inspect initializer & header expressions under inner scope.
    scopedRanges.push([p + 2, closeParen]);
  }
  if (bodyStart < stmtEnd) {
    if (
      tokens[bodyStart]?.kind === "punct" &&
      tokens[bodyStart]?.value === "{" &&
      tokens[stmtEnd - 1]?.kind === "punct" &&
      tokens[stmtEnd - 1]?.value === "}"
    ) {
      scopedRanges.push([bodyStart + 1, stmtEnd - 1]);
    } else {
      scopedRanges.push([bodyStart, stmtEnd]);
    }
  }
  return { shadowed, unshadowedRanges, scopedRanges, endIdx: stmtEnd, forOfBinding };
}

function tryParseCatchScope(
  tokens: JsToken[],
  idx: number,
  bodyEnd: number,
): ScopedBlockParse | null {
  const tok = tokens[idx];
  if (!tok || tok.kind !== "ident" || tok.value !== "catch") return null;
  if (idx + 1 >= bodyEnd || tokens[idx + 1]?.kind !== "punct" || tokens[idx + 1]?.value !== "(") {
    return null;
  }
  const closeParen = findMatchingClose(tokens, idx + 1, "(", ")");
  if (closeParen < 0 || closeParen + 1 >= bodyEnd) return null;
  if (tokens[closeParen + 1]?.kind !== "punct" || tokens[closeParen + 1]?.value !== "{") {
    return null;
  }
  const closeBrace = findMatchingClose(tokens, closeParen + 1, "{", "}");
  if (closeBrace < 0 || closeBrace >= bodyEnd) return null;
  const shadowed = collectBoundIdentifiers([tokens.slice(idx + 2, closeParen)]);
  if (shadowed.size === 0) return null;
  return {
    shadowed,
    unshadowedRanges: [],
    scopedRanges: [[closeParen + 2, closeBrace]],
    endIdx: closeBrace + 1,
  };
}

function collectBlockLexicalBindings(
  tokens: JsToken[],
  blockStart: number,
  blockEnd: number,
): Set<string> {
  const bound = new Set<string>();
  let i = blockStart;
  while (i < blockEnd) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && (tok.value === "{" || tok.value === "(" || tok.value === "[")) {
      const close = findMatchingClose(
        tokens,
        i,
        tok.value,
        tok.value === "{" ? "}" : tok.value === "(" ? ")" : "]",
      );
      if (close > i && close < blockEnd) {
        i = close + 1;
        continue;
      }
    }
    if (tok.kind === "ident" && (tok.value === "const" || tok.value === "let" || tok.value === "var")) {
      const next = collectDeclaratorBindings(tokens, i + 1, blockEnd, bound);
      i = Math.max(i + 1, next);
      continue;
    }
    if (
      tok.kind === "ident" &&
      (tok.value === "class" || tok.value === "function") &&
      i + 1 < blockEnd
    ) {
      let nameIdx = i + 1;
      if (tok.value === "function" && tokens[nameIdx]?.kind === "punct" && tokens[nameIdx]?.value === "*") {
        nameIdx++;
      }
      if (tokens[nameIdx]?.kind === "ident") {
        bound.add(tokens[nameIdx]!.value);
      }
    }
    i++;
  }
  return bound;
}

function tryParseStatementBlockScope(
  tokens: JsToken[],
  idx: number,
  bodyStart: number,
  bodyEnd: number,
): ScopedBlockParse | null {
  const tok = tokens[idx];
  if (!tok || tok.kind !== "punct" || tok.value !== "{") return null;
  const prev = idx > bodyStart ? tokens[idx - 1] : undefined;
  const isBlockPosition =
    idx === bodyStart ||
    (prev?.kind === "punct" &&
      (prev.value === ";" || prev.value === "{" || prev.value === "}" || prev.value === ")")) ||
    (prev?.kind === "ident" &&
      (prev.value === "else" ||
        prev.value === "try" ||
        prev.value === "finally" ||
        prev.value === "do"));
  if (!isBlockPosition) return null;
  const closeBrace = findMatchingClose(tokens, idx, "{", "}");
  if (closeBrace < 0 || closeBrace >= bodyEnd) return null;
  // Destructuring assignment `{ a } = obj` is not a statement block.
  if (
    closeBrace + 1 < bodyEnd &&
    tokens[closeBrace + 1]?.kind === "punct" &&
    tokens[closeBrace + 1]?.value === "="
  ) {
    return null;
  }
  const shadowed = collectBlockLexicalBindings(tokens, idx + 1, closeBrace);
  if (shadowed.size === 0) return null;
  return {
    shadowed,
    unshadowedRanges: [],
    scopedRanges: [[idx + 1, closeBrace]],
    endIdx: closeBrace + 1,
  };
}

function findTopLevelEquals(tokens: JsToken[]): number {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
      depth--;
      continue;
    }
    if (depth === 0 && tok.kind === "punct" && tok.value === "=") {
      return i;
    }
  }
  return -1;
}

function extractNestedDefaultExprs(tokens: JsToken[]): JsToken[][] {
  const exprs: JsToken[][] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "[" || tok.value === "("))) {
      depth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === "]" || tok.value === ")")) {
      depth--;
      continue;
    }
    if (depth > 0 && tok.kind === "punct" && tok.value === "=") {
      const start = i + 1;
      let innerDepth = 0;
      let j = start;
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (isOpenBrace(t) || (t.kind === "punct" && (t.value === "[" || t.value === "("))) {
          innerDepth++;
        } else if (t.kind === "punct" && (t.value === "}" || t.value === "]" || t.value === ")")) {
          if (innerDepth === 0) break;
          innerDepth--;
        } else if (innerDepth === 0 && t.kind === "punct" && t.value === ",") {
          break;
        }
        j++;
      }
      if (j > start) {
        exprs.push(tokens.slice(start, j));
      }
    }
  }
  return exprs;
}

function inspectNestedFunctionParams(
  params: JsToken[][],
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  localStrings: Map<string, string | null>,
  bundleIndex: BundleFunctionIndex,
  visited: Set<string>,
  sharedRetained?: RetainedEnvBindings,
): {
  usesEnvDb: boolean;
  shadowed: Set<string>;
  extraInnerAliases: Set<string>;
  extraInnerWrapped: Map<string, Set<string>>;
} {
  const shadowed = new Set<string>();
  const extraInnerAliases = new Set<string>();
  const extraInnerWrapped = new Map<string, Set<string>>();

  for (const param of params) {
    const boundHere = collectBoundIdentifiers([param]);
    for (const id of boundHere) shadowed.add(id);

    const { innerAliases: paramAliases, innerWrapped: paramWrapped } = filterShadowedEnv(
      aliases,
      wrapped,
      shadowed,
    );
    const paramStrings = new Map(localStrings);
    for (const s of shadowed) paramStrings.delete(s);

    const eqIdx = findTopLevelEquals(param);
    const lhs = eqIdx >= 0 ? param.slice(0, eqIdx) : param;
    const rhs = eqIdx >= 0 ? param.slice(eqIdx + 1) : [];

    // Inspect default value expressions nested inside destructuring patterns (e.g. `{ db = env.db } = {}`).
    if (paramAliases.size > 0 || paramWrapped.size > 0) {
      for (const nestedDefault of extractNestedDefaultExprs(lhs)) {
        if (
          analyzeBodyRangeForEnvDb(
            nestedDefault,
            0,
            nestedDefault.length,
            paramAliases,
            paramWrapped,
            bundleIndex,
            visited,
            paramStrings,
            undefined,
            undefined,
            sharedRetained,
          )
        ) {
          return { usesEnvDb: true, shadowed, extraInnerAliases, extraInnerWrapped };
        }
      }
    }

    if (rhs.length === 0) continue;

    // Inspect top-level parameter default expression (e.g. `(db = env.db) => ...` or `(x = save(env)) => ...`).
    if (
      (paramAliases.size > 0 || paramWrapped.size > 0) &&
      analyzeBodyRangeForEnvDb(
        rhs,
        0,
        rhs.length,
        paramAliases,
        paramWrapped,
        bundleIndex,
        visited,
        paramStrings,
        undefined,
        undefined,
        sharedRetained,
      )
    ) {
      return { usesEnvDb: true, shadowed, extraInnerAliases, extraInnerWrapped };
    }

    // Track environment aliases/wrappers bound via parameter defaults (e.g. `(e = env) => e.db.exec(...)`).
    if (exprResolvesToEnvAlias(rhs, paramAliases, paramWrapped, paramStrings)) {
      if (lhs.length === 1 && lhs[0]!.kind === "ident") {
        extraInnerAliases.add(lhs[0]!.value);
      } else if (lhs.length >= 2 && lhs[0]!.kind === "punct" && lhs[0]!.value === "{") {
        const closeObj = findMatchingClose(lhs, 0, "{", "}");
        if (closeObj > 0) {
          const inspected = inspectObjectPattern(lhs, 0, closeObj);
          if (inspected.bindsDb) {
            return { usesEnvDb: true, shadowed, extraInnerAliases, extraInnerWrapped };
          }
          if (inspected.restAlias) {
            extraInnerAliases.add(inspected.restAlias);
          }
        }
      }
    } else {
      let wrappedProps: string[] = [];
      if (rhs.length === 1 && rhs[0]!.kind === "ident" && paramWrapped.has(rhs[0]!.value)) {
        wrappedProps = [...paramWrapped.get(rhs[0]!.value)!];
      } else {
        wrappedProps = findWrappedAliasPropsInObjectArg(
          rhs,
          paramAliases,
          paramWrapped,
          paramStrings,
        );
      }
      if (wrappedProps.length > 0) {
        if (lhs.length === 1 && lhs[0]!.kind === "ident") {
          let set = extraInnerWrapped.get(lhs[0]!.value);
          if (!set) {
            set = new Set();
            extraInnerWrapped.set(lhs[0]!.value, set);
          }
          for (const prop of wrappedProps) set.add(prop);
        } else if (lhs.length >= 2 && lhs[0]!.kind === "punct" && lhs[0]!.value === "{") {
          const closeObj = findMatchingClose(lhs, 0, "{", "}");
          if (closeObj > 0) {
            for (const prop of wrappedProps) {
              const res = inspectObjectPatternForProp(lhs, 0, closeObj, prop);
              if (res.nestedObjectRange) {
                const inner = inspectObjectPattern(
                  lhs,
                  res.nestedObjectRange[0],
                  res.nestedObjectRange[1],
                );
                if (inner.bindsDb) {
                  return { usesEnvDb: true, shadowed, extraInnerAliases, extraInnerWrapped };
                }
                if (inner.restAlias) extraInnerAliases.add(inner.restAlias);
              } else if (res.boundAlias) {
                extraInnerAliases.add(res.boundAlias);
              }
            }
          }
        }
      }
    }
  }

  return { usesEnvDb: false, shadowed, extraInnerAliases, extraInnerWrapped };
}

function collectMatchedCallForwards(
  args: JsToken[][],
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  localStrings: Map<string, string | null>,
  envReturningFns?: Map<string, EnvReturnInfo>,
  bundleIndex?: BundleFunctionIndex,
): Array<{ argIdx: number; wrappedProp?: string }> {
  const matchedForwards: Array<{ argIdx: number; wrappedProp?: string }> = [];
  for (let argIdx = 0; argIdx < args.length; argIdx++) {
    const argTokens = args[argIdx]!;
    if (argTokens.length === 1 && argTokens[0]!.kind === "ident") {
      const ident = argTokens[0]!.value;
      if (aliases.has(ident)) {
        matchedForwards.push({ argIdx });
      } else if (wrapped.has(ident)) {
        for (const propName of wrapped.get(ident)!) {
          matchedForwards.push({ argIdx, wrappedProp: propName });
        }
      }
    } else {
      const classified = classifyDirectRhsAssignment(
        argTokens,
        0,
        argTokens.length,
        aliases,
        wrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
      );
      if (classified.isAlias) {
        matchedForwards.push({ argIdx });
      }
      for (const propName of classified.wrappedPaths) {
        matchedForwards.push({ argIdx, wrappedProp: propName });
      }
      if (!classified.isAlias && exprResolvesToEnvAlias(argTokens, aliases, wrapped, localStrings)) {
        matchedForwards.push({ argIdx });
      }
    }
  }
  return matchedForwards;
}

function extractInvocationArgsAt(
  tokens: JsToken[],
  afterFnIdx: number,
  bodyEnd: number,
): JsToken[][] | null {
  if (afterFnIdx >= bodyEnd) return null;
  // Direct call: `(fn)(arg0, arg1)` or `function(...){...}(arg0, arg1)`
  if (tokens[afterFnIdx]?.kind === "punct" && tokens[afterFnIdx]?.value === "(") {
    const closeParen = findMatchingClose(tokens, afterFnIdx, "(", ")");
    if (closeParen > afterFnIdx && closeParen < bodyEnd) {
      return splitTopLevelParams(tokens.slice(afterFnIdx + 1, closeParen));
    }
  }
  // `.call(thisArg, arg0, arg1)`
  if (
    afterFnIdx + 3 < bodyEnd &&
    tokens[afterFnIdx]?.kind === "punct" &&
    tokens[afterFnIdx]?.value === "." &&
    tokens[afterFnIdx + 1]?.kind === "ident" &&
    tokens[afterFnIdx + 1]?.value === "call" &&
    tokens[afterFnIdx + 2]?.kind === "punct" &&
    tokens[afterFnIdx + 2]?.value === "("
  ) {
    const closeParen = findMatchingClose(tokens, afterFnIdx + 2, "(", ")");
    if (closeParen > afterFnIdx + 2 && closeParen < bodyEnd) {
      const allArgs = splitTopLevelParams(tokens.slice(afterFnIdx + 3, closeParen));
      return allArgs.slice(1);
    }
  }
  return null;
}

function tryParseParenthesizedIife(
  tokens: JsToken[],
  idx: number,
  bodyEnd: number,
): { fn: ParsedFunction; skipEndIdx: number; callArgs: JsToken[][] } | null {
  if (tokens[idx]?.kind !== "punct" || tokens[idx]?.value !== "(") return null;
  const closeWrap = findMatchingClose(tokens, idx, "(", ")");
  if (closeWrap <= idx + 1 || closeWrap >= bodyEnd) return null;

  let innerStart = idx + 1;
  let innerEnd = closeWrap;
  while (
    innerStart < innerEnd &&
    tokens[innerStart]?.kind === "punct" &&
    tokens[innerStart]?.value === "(" &&
    findMatchingClose(tokens, innerStart, "(", ")") === innerEnd - 1
  ) {
    innerStart++;
    innerEnd--;
  }

  const fn = tryParseNestedFunction(tokens, innerStart, innerEnd);
  if (!fn || fn.bodyEnd !== innerEnd) return null;

  const callArgs = extractInvocationArgsAt(tokens, closeWrap + 1, bodyEnd);
  if (!callArgs) return null;
  return { fn, skipEndIdx: closeWrap + 1, callArgs };
}

function collectControlHeaderCloseParens(
  tokens: JsToken[],
  bodyStart: number,
  bodyEnd: number,
): Set<number> {
  const closeParens = new Set<number>();
  for (let i = bodyStart; i < bodyEnd; i++) {
    const t = tokens[i]!;
    if (
      t.kind === "ident" &&
      (t.value === "if" || t.value === "while" || t.value === "for" || t.value === "with") &&
      i + 1 < bodyEnd
    ) {
      let openIdx = i + 1;
      if (t.value === "for" && tokens[openIdx]?.kind === "ident" && tokens[openIdx]?.value === "await") {
        openIdx++;
      }
      if (tokens[openIdx]?.kind === "punct" && tokens[openIdx]?.value === "(") {
        const closeIdx = findMatchingClose(tokens, openIdx, "(", ")");
        if (closeIdx > openIdx && closeIdx < bodyEnd) {
          closeParens.add(closeIdx);
        }
      }
    }
  }
  return closeParens;
}

interface EnvReturnInfo {
  isAlias: boolean;
  wrappedPaths: string[];
}

function mergeEnvReturnInfo(
  map: Map<string, EnvReturnInfo>,
  name: string,
  info: EnvReturnInfo,
): boolean {
  if (!info.isAlias && info.wrappedPaths.length === 0) return false;
  const existing = map.get(name);
  if (!existing) {
    map.set(name, { isAlias: info.isAlias, wrappedPaths: [...new Set(info.wrappedPaths)] });
    return true;
  }
  let changed = false;
  if (info.isAlias && !existing.isAlias) {
    existing.isAlias = true;
    changed = true;
  }
  for (const p of info.wrappedPaths) {
    if (!existing.wrappedPaths.includes(p)) {
      existing.wrappedPaths.push(p);
      changed = true;
    }
  }
  return changed;
}

const STMT_BOUNDARY_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "try",
  "catch",
  "finally",
  "throw",
  "break",
  "continue",
  "function",
  "class",
  "export",
  "import",
]);

const PREFIX_OR_INFIX_KEYWORDS = new Set([
  "await",
  "typeof",
  "void",
  "new",
  "delete",
  "in",
  "instanceof",
  "of",
  "yield",
]);

function findRhsExpressionEnd(tokens: JsToken[], rhsIdx: number, bodyEnd: number): number {
  let depth = 0;
  for (let i = rhsIdx; i < bodyEnd; i++) {
    const t = tokens[i]!;
    if (isOpenBrace(t) || (t.kind === "punct" && (t.value === "(" || t.value === "["))) {
      depth++;
      continue;
    }
    if (t.kind === "punct" && (t.value === "}" || t.value === ")" || t.value === "]")) {
      if (depth === 0) return i;
      depth--;
      continue;
    }
    if (depth > 0) continue;
    if (t.kind === "punct" && (t.value === ";" || t.value === "," || t.value === "=")) {
      return i;
    }
    if (i > rhsIdx && t.kind === "ident") {
      if (STMT_BOUNDARY_KEYWORDS.has(t.value)) return i;
      const prev = tokens[i - 1];
      if (prev?.kind === "ident" && !PREFIX_OR_INFIX_KEYWORDS.has(prev.value)) {
        return i;
      }
    }
  }
  return bodyEnd;
}

function classifyDirectRhsAssignment(
  tokens: JsToken[],
  rhsIdx: number,
  bodyEnd: number,
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  localStrings: Map<string, string | null>,
  envReturningFns?: Map<string, EnvReturnInfo>,
  bundleIndex?: BundleFunctionIndex,
  exprDepth = 0,
): { isAlias: boolean; wrappedPaths: string[] } {
  if (exprDepth > 8) return { isAlias: false, wrappedPaths: [] };

  // Unwrap leading `await` and matching outer parentheses `(expr)`
  while (rhsIdx < bodyEnd && tokens[rhsIdx]?.kind === "ident" && tokens[rhsIdx]?.value === "await") {
    rhsIdx++;
  }
  const exprEnd = findRhsExpressionEnd(tokens, rhsIdx, bodyEnd);
  if (rhsIdx >= exprEnd) return { isAlias: false, wrappedPaths: [] };

  // Handle conditional `cond ? cons : alt` and logical `a ?? b`, `a || b`, `a && b` at depth 0.
  {
    let depth = 0;
    let ternaryDepth = 0;
    let firstQ = -1;
    let matchingColon = -1;
    const logicalSplits: Array<{ idx: number; op: string }> = [];
    for (let i = rhsIdx; i < exprEnd; i++) {
      const t = tokens[i]!;
      if (isOpenBrace(t) || (t.kind === "punct" && (t.value === "(" || t.value === "["))) {
        depth++;
        continue;
      }
      if (t.kind === "punct" && (t.value === "}" || t.value === ")" || t.value === "]")) {
        if (depth > 0) depth--;
        continue;
      }
      if (depth > 0) continue;
      if (t.kind === "punct" && t.value === "?") {
        if (firstQ < 0) firstQ = i;
        ternaryDepth++;
      } else if (t.kind === "punct" && t.value === ":" && ternaryDepth > 0) {
        ternaryDepth--;
        if (ternaryDepth === 0 && firstQ >= 0 && matchingColon < 0) {
          matchingColon = i;
          break;
        }
      } else if (
        firstQ < 0 &&
        t.kind === "punct" &&
        (t.value === "??" || t.value === "||" || t.value === "&&")
      ) {
        logicalSplits.push({ idx: i, op: t.value });
      }
    }
    if (firstQ >= 0 && matchingColon > firstQ) {
      const cons = classifyDirectRhsAssignment(
        tokens,
        firstQ + 1,
        matchingColon,
        aliases,
        wrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
        exprDepth + 1,
      );
      const alt = classifyDirectRhsAssignment(
        tokens,
        matchingColon + 1,
        exprEnd,
        aliases,
        wrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
        exprDepth + 1,
      );
      return {
        isAlias: cons.isAlias || alt.isAlias,
        wrappedPaths: [...new Set([...cons.wrappedPaths, ...alt.wrappedPaths])],
      };
    }
    if (logicalSplits.length > 0) {
      let isAlias = false;
      const wrappedPaths = new Set<string>();
      const ranges: Array<[number, number]> = [];
      let segStart = rhsIdx;
      for (const split of logicalSplits) {
        if (split.op !== "&&") {
          ranges.push([segStart, split.idx]);
        }
        segStart = split.idx + 1;
      }
      ranges.push([segStart, exprEnd]);
      for (const [rStart, rEnd] of ranges) {
        if (rStart >= rEnd) continue;
        const part = classifyDirectRhsAssignment(
          tokens,
          rStart,
          rEnd,
          aliases,
          wrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
          exprDepth + 1,
        );
        if (part.isAlias) isAlias = true;
        for (const p of part.wrappedPaths) wrappedPaths.add(p);
      }
      return { isAlias, wrappedPaths: [...wrappedPaths] };
    }
  }

  if (tokens[rhsIdx]?.kind === "punct" && tokens[rhsIdx]?.value === "(") {
    const closeWrap = findMatchingClose(tokens, rhsIdx, "(", ")");
    if (closeWrap > rhsIdx + 1 && closeWrap < exprEnd) {
      const afterWrap = tokens[closeWrap + 1];
      if (!(afterWrap?.kind === "punct" && (afterWrap.value === "(" || afterWrap.value === "=>"))) {
        return classifyDirectRhsAssignment(
          tokens,
          rhsIdx + 1,
          closeWrap,
          aliases,
          wrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
          exprDepth + 1,
        );
      }
    }
  }

  const rhsTok = tokens[rhsIdx];
  if (!rhsTok) return { isAlias: false, wrappedPaths: [] };

  // `x = getEnv()` or `x = identity(env)`
  if (
    rhsTok.kind === "ident" &&
    rhsIdx + 1 < bodyEnd &&
    tokens[rhsIdx + 1]?.kind === "punct" &&
    tokens[rhsIdx + 1]?.value === "("
  ) {
    const closeParen = findMatchingClose(tokens, rhsIdx + 1, "(", ")");
    if (closeParen > rhsIdx + 1 && closeParen < bodyEnd) {
      const callRet = resolveCallEnvReturn(
        tokens,
        rhsIdx,
        closeParen,
        aliases,
        wrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
      );
      if (callRet) {
        const afterCall = tokens[closeParen + 1];
        const hasMemberSuffix =
          afterCall?.kind === "punct" &&
          (afterCall.value === "." || afterCall.value === "?." || afterCall.value === "[");
        if (!hasMemberSuffix) {
          return callRet;
        }
        if (callRet.wrappedPaths.length > 0) {
          const chain = matchWrappedMemberChain(
            tokens,
            closeParen + 1,
            bodyEnd,
            new Set(callRet.wrappedPaths),
            localStrings,
          );
          if (chain) {
            const afterChain = tokens[chain.nextIdx];
            const hasMore =
              afterChain?.kind === "punct" &&
              (afterChain.value === "." || afterChain.value === "?." || afterChain.value === "[");
            if (!hasMore) {
              return chain.kind === "alias"
                ? { isAlias: true, wrappedPaths: [] }
                : { isAlias: false, wrappedPaths: chain.remainingPaths };
            }
          }
        }
      }
    }
  }

  // `x = { ... }`
  if (rhsTok.kind === "punct" && rhsTok.value === "{") {
    const closeObj = findMatchingClose(tokens, rhsIdx, "{", "}");
    if (closeObj > rhsIdx && closeObj < bodyEnd) {
      const objSlice = tokens.slice(rhsIdx, closeObj + 1);
      return {
        isAlias: hasSpreadAliasInObjectLiteral(objSlice, aliases, wrapped),
        wrappedPaths: findWrappedAliasPropsInObjectArg(objSlice, aliases, wrapped, localStrings),
      };
    }
    return { isAlias: false, wrappedPaths: [] };
  }

  // `x = [ ... ]`
  if (rhsTok.kind === "punct" && rhsTok.value === "[") {
    const closeArr = findMatchingClose(tokens, rhsIdx, "[", "]");
    if (closeArr > rhsIdx && closeArr < bodyEnd) {
      const arrSlice = tokens.slice(rhsIdx, closeArr + 1);
      return {
        isAlias: false,
        wrappedPaths: findWrappedAliasPropsInArrayArg(arrSlice, aliases, wrapped, localStrings),
      };
    }
    return { isAlias: false, wrappedPaths: [] };
  }

  // `x = Promise.resolve(env)` / `Object.freeze(env)` / `Object.seal(env)` / `Object.preventExtensions(env)`
  if (
    rhsTok.kind === "ident" &&
    (rhsTok.value === "Object" || rhsTok.value === "Promise") &&
    rhsIdx + 3 < bodyEnd &&
    tokens[rhsIdx + 1]?.kind === "punct" &&
    tokens[rhsIdx + 1]?.value === "." &&
    tokens[rhsIdx + 2]?.kind === "ident" &&
    ((rhsTok.value === "Object" &&
      (tokens[rhsIdx + 2]?.value === "freeze" ||
        tokens[rhsIdx + 2]?.value === "seal" ||
        tokens[rhsIdx + 2]?.value === "preventExtensions")) ||
      (rhsTok.value === "Promise" && tokens[rhsIdx + 2]?.value === "resolve")) &&
    tokens[rhsIdx + 3]?.kind === "punct" &&
    tokens[rhsIdx + 3]?.value === "("
  ) {
    const closeCall = findMatchingClose(tokens, rhsIdx + 3, "(", ")");
    if (closeCall > rhsIdx + 3 && closeCall < bodyEnd) {
      const innerArgs = splitTopLevelParams(tokens.slice(rhsIdx + 4, closeCall));
      if (innerArgs.length >= 1 && innerArgs[0]!.length > 0) {
        return classifyDirectRhsAssignment(
          innerArgs[0]!,
          0,
          innerArgs[0]!.length,
          aliases,
          wrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
        );
      }
    }
    return { isAlias: false, wrappedPaths: [] };
  }

  // `x = Object.assign({}, env)`
  if (
    rhsTok.kind === "ident" &&
    rhsTok.value === "Object" &&
    rhsIdx + 3 < bodyEnd &&
    tokens[rhsIdx + 1]?.kind === "punct" &&
    tokens[rhsIdx + 1]?.value === "." &&
    tokens[rhsIdx + 2]?.kind === "ident" &&
    tokens[rhsIdx + 2]?.value === "assign" &&
    tokens[rhsIdx + 3]?.kind === "punct" &&
    tokens[rhsIdx + 3]?.value === "("
  ) {
    const closeAssign = findMatchingClose(tokens, rhsIdx + 3, "(", ")");
    if (closeAssign > rhsIdx + 3 && closeAssign < bodyEnd) {
      const assignArgs = splitTopLevelParams(tokens.slice(rhsIdx + 4, closeAssign));
      const copiesAlias = assignArgs.some((a) =>
        exprResolvesToEnvAlias(a, aliases, wrapped, localStrings),
      );
      return { isAlias: copiesAlias, wrappedPaths: [] };
    }
    return { isAlias: false, wrappedPaths: [] };
  }

  // `x = ident` or `x = ident.<memberChain>`
  if (rhsTok.kind === "ident") {
    const after = tokens[rhsIdx + 1];
    const hasMemberSuffix =
      after?.kind === "punct" && (after.value === "." || after.value === "?." || after.value === "[");
    if (!hasMemberSuffix) {
      return {
        isAlias: aliases.has(rhsTok.value),
        wrappedPaths: wrapped.has(rhsTok.value) ? [...wrapped.get(rhsTok.value)!] : [],
      };
    }
    if (wrapped.has(rhsTok.value)) {
      const chain = matchWrappedMemberChain(
        tokens,
        rhsIdx + 1,
        bodyEnd,
        wrapped.get(rhsTok.value)!,
        localStrings,
      );
      if (chain) {
        const afterChain = tokens[chain.nextIdx];
        const hasMore =
          afterChain?.kind === "punct" &&
          (afterChain.value === "." || afterChain.value === "?." || afterChain.value === "[");
        if (!hasMore) {
          return chain.kind === "alias"
            ? { isAlias: true, wrappedPaths: [] }
            : { isAlias: false, wrappedPaths: chain.remainingPaths };
        }
      }
    }
  }

  return { isAlias: false, wrappedPaths: [] };
}

function analyzeFunctionReturnsEnv(
  fn: ParsedFunction,
  outerAliases: Set<string>,
  outerWrapped: Map<string, Set<string>>,
  localStrings: Map<string, string | null>,
  envReturningFns?: Map<string, EnvReturnInfo>,
  bundleIndex?: BundleFunctionIndex,
  paramForward?: { argIdx: number; wrappedProp?: string },
): EnvReturnInfo {
  const shadowed = collectBoundIdentifiers(fn.params);
  const { innerAliases, innerWrapped } = filterShadowedEnv(outerAliases, outerWrapped, shadowed);

  if (paramForward) {
    const param = fn.params[paramForward.argIdx];
    if (param && param.length > 0 && param[0]!.kind === "ident") {
      if (paramForward.wrappedProp !== undefined) {
        addWrappedPath(innerWrapped, param[0]!.value, paramForward.wrappedProp);
      } else {
        innerAliases.add(param[0]!.value);
      }
    }
  }

  if (innerAliases.size === 0 && innerWrapped.size === 0) {
    return { isAlias: false, wrappedPaths: [] };
  }

  const tokens = fn.tokens;
  const isBlockBody =
    tokens[fn.bodyStart]?.kind === "punct" && tokens[fn.bodyStart]?.value === "{";
  if (!isBlockBody) {
    return classifyDirectRhsAssignment(
      tokens,
      fn.bodyStart,
      fn.bodyEnd,
      innerAliases,
      innerWrapped,
      localStrings,
      envReturningFns,
      bundleIndex,
    );
  }

  let isAlias = false;
  const wrappedPaths = new Set<string>();
  const scanStart = fn.bodyStart + 1;
  const scanEnd = Math.max(scanStart, fn.bodyEnd - 1);
  for (let i = scanStart; i < scanEnd; i++) {
    const nested = tryParseNestedFunction(tokens, i, scanEnd);
    if (nested) {
      i = nested.bodyEnd - 1;
      continue;
    }
    const tok = tokens[i]!;
    if (tok.kind === "ident" && tok.value === "return" && i + 1 < scanEnd) {
      const classified = classifyDirectRhsAssignment(
        tokens,
        i + 1,
        scanEnd,
        innerAliases,
        innerWrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
      );
      if (classified.isAlias) isAlias = true;
      for (const p of classified.wrappedPaths) wrappedPaths.add(p);
    }
  }
  return { isAlias, wrappedPaths: [...wrappedPaths] };
}

function resolveCallEnvReturn(
  tokens: JsToken[],
  fnIdentIdx: number,
  closeParen: number,
  aliases: Set<string>,
  wrapped: Map<string, Set<string>>,
  localStrings: Map<string, string | null>,
  envReturningFns?: Map<string, EnvReturnInfo>,
  bundleIndex?: BundleFunctionIndex,
): EnvReturnInfo | null {
  const fnName = tokens[fnIdentIdx]!.value;
  const prev = tokens[fnIdentIdx - 1];
  const isMethodCall = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");

  if (!isMethodCall && envReturningFns?.has(fnName)) {
    return envReturningFns.get(fnName)!;
  }

  if (!bundleIndex) return null;
  const args = splitTopLevelParams(tokens.slice(fnIdentIdx + 2, closeParen));
  const forwards = collectMatchedCallForwards(args, aliases, wrapped, localStrings, envReturningFns, bundleIndex);
  if (forwards.length === 0) return null;

  let candidate: ParsedFunction | undefined;
  if (isMethodCall) {
    const receiver = tokens[fnIdentIdx - 2];
    if (receiver?.kind === "ident") {
      candidate = bundleIndex.byQualifiedName.get(`${receiver.value}.${fnName}`);
    }
  } else {
    candidate = bundleIndex.byName.get(fnName);
  }
  if (!candidate) return null;

  let isAlias = false;
  const wrappedPaths = new Set<string>();
  for (const fwd of forwards) {
    const ret = analyzeFunctionReturnsEnv(
      candidate,
      new Set(),
      new Map(),
      localStrings,
      undefined,
      undefined,
      fwd,
    );
    if (ret.isAlias) isAlias = true;
    for (const p of ret.wrappedPaths) wrappedPaths.add(p);
  }
  if (!isAlias && wrappedPaths.size === 0) return null;
  return { isAlias, wrappedPaths: [...wrappedPaths] };
}

function resolveSingleConstString(
  exprTokens: JsToken[],
  localStrings: Map<string, string | null>,
): string | null {
  return evalConstStringExpr(exprTokens, 0, exprTokens.length, localStrings);
}

function collectCallbackArgs(
  args: JsToken[][],
  bundleIndex: BundleFunctionIndex,
  localCallbackFns?: Map<string, ParsedFunction>,
): Map<number, ParsedFunction> | undefined {
  let out: Map<number, ParsedFunction> | undefined;
  for (let idx = 0; idx < args.length; idx++) {
    const argTokens = args[idx]!;
    if (argTokens.length === 0) continue;
    let fn: ParsedFunction | null = tryParseNestedFunction(argTokens, 0, argTokens.length);
    if (!fn && argTokens.length === 1 && argTokens[0]!.kind === "ident") {
      const name = argTokens[0]!.value;
      fn = localCallbackFns?.get(name) ?? bundleIndex.byName.get(name) ?? null;
    }
    if (fn) {
      if (!out) out = new Map();
      out.set(idx, fn);
    }
  }
  return out;
}

function collectConstStringArgs(
  args: JsToken[][],
  localStrings: Map<string, string | null>,
): Map<number, string> | undefined {
  let out: Map<number, string> | undefined;
  for (let idx = 0; idx < args.length; idx++) {
    const val = resolveSingleConstString(args[idx]!, localStrings);
    if (val !== null) {
      if (!out) out = new Map();
      out.set(idx, val);
    }
  }
  return out;
}

function isUnconditionalTopLevelPosition(
  tokens: JsToken[],
  idx: number,
  bodyStart: number,
  braceDepth: number,
  parenDepth: number,
  bracketDepth: number,
  controlHeaderCloseParens: Set<number>,
): boolean {
  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) return false;
  if (idx === bodyStart) return true;
  const prevIdx = idx - 1;
  if (controlHeaderCloseParens.has(prevIdx)) return false;
  const prev = tokens[prevIdx];
  if (!prev) return true;
  if (prev.kind === "ident" && (prev.value === "else" || prev.value === "do")) return false;
  if (
    prev.kind === "punct" &&
    (prev.value === "?" ||
      prev.value === ":" ||
      prev.value === "&&" ||
      prev.value === "||" ||
      prev.value === "??")
  ) {
    return false;
  }
  return true;
}

const ARRAY_ITER_METHODS = new Set([
  "map",
  "forEach",
  "flatMap",
  "filter",
  "find",
  "some",
  "every",
]);

function inspectArrayIterCallbackForEnvDb(
  paths: Iterable<string>,
  cbFn: ParsedFunction,
  bundleIndex: BundleFunctionIndex,
  visited: Set<string>,
  sharedRetained: RetainedEnvBindings | undefined,
  retainedOut: RetainedEnvBindings | undefined,
  depth: number,
): boolean {
  for (const propPath of paths) {
    const sepIdx = propPath.indexOf(WRAPPED_PATH_SEP);
    const idxSeg = sepIdx >= 0 ? propPath.slice(0, sepIdx) : propPath;
    const restPath = sepIdx >= 0 ? propPath.slice(sepIdx + 1) : undefined;
    const numIdx = Number(idxSeg);
    if (!Number.isInteger(numIdx) || numIdx < 0) continue;
    if (
      analyzeFunctionForEnvDb(
        cbFn,
        0,
        bundleIndex,
        visited,
        restPath,
        sharedRetained,
        retainedOut,
        undefined,
        undefined,
        depth + 1,
      )
    ) {
      return true;
    }
  }
  return false;
}

const MAX_ANALYSIS_DEPTH = 24;
const MAX_VISITED_STATES = 512;

function analyzeBodyRangeForEnvDb(
  tokens: JsToken[],
  bodyStart: number,
  bodyEnd: number,
  initialAliases: Set<string>,
  initialWrapped: Map<string, Set<string>>,
  bundleIndex: BundleFunctionIndex,
  visited: Set<string>,
  inheritedStrings?: Map<string, string | null>,
  retainedOut?: RetainedEnvBindings,
  localDeclaredNames?: Set<string>,
  sharedRetained?: RetainedEnvBindings,
  localCallbackFns?: Map<string, ParsedFunction>,
  depth = 0,
): boolean {
  if (depth >= MAX_ANALYSIS_DEPTH || visited.size >= MAX_VISITED_STATES) {
    return false;
  }
  const aliases = new Set(initialAliases);
  const wrapped = new Map<string, Set<string>>();
  for (const [k, props] of initialWrapped) {
    wrapped.set(k, new Set(props));
  }
  const localStrings = new Map<string, string | null>(
    inheritedStrings ?? bundleIndex.constStrings,
  );
  const envReturningFns = new Map<string, EnvReturnInfo>();
  const localClosureFns = new Map<string, ParsedFunction>();

  // First pass: collect aliases, env-returning local helpers, local closures, and constant string keys at this lexical scope (monotonic + bounded).
  let changed = true;
  let iterations = 0;
  while (changed && iterations++ < 64) {
    changed = false;
    for (let i = bodyStart; i < bodyEnd; i++) {
      const nested = tryParseNestedFunction(tokens, i, bodyEnd);
      if (nested) {
        // Track named local function declarations returning `env`: `function getEnv() { return env; }`
        let fnName: string | null = null;
        let nameCursor = i;
        if (tokens[nameCursor]?.kind === "ident" && tokens[nameCursor]?.value === "async") {
          nameCursor++;
        }
        if (tokens[nameCursor]?.kind === "ident" && tokens[nameCursor]?.value === "function") {
          nameCursor++;
          if (tokens[nameCursor]?.kind === "punct" && tokens[nameCursor]?.value === "*") {
            nameCursor++;
          }
          if (tokens[nameCursor]?.kind === "ident") {
            fnName = tokens[nameCursor]!.value;
          }
        }
        if (fnName) {
          localClosureFns.set(fnName, nested);
          const retInfo = analyzeFunctionReturnsEnv(
            nested,
            aliases,
            wrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (mergeEnvReturnInfo(envReturningFns, fnName, retInfo)) {
            changed = true;
          }
        }
        i = nested.bodyEnd - 1;
        continue;
      }
      const scopedBlock =
        tryParseForLoopScope(tokens, i, bodyEnd) ??
        tryParseCatchScope(tokens, i, bodyEnd) ??
        tryParseStatementBlockScope(tokens, i, bodyStart, bodyEnd);
      if (scopedBlock && shadowsAnyEnv(aliases, wrapped, scopedBlock.shadowed)) {
        i = scopedBlock.endIdx - 1;
        continue;
      }
      const tok = tokens[i]!;
      // Track `const getEnv = () => env` / `const getEnv = function() { return env; }` / `const e = getEnv()`
      if (
        tok.kind === "ident" &&
        i + 2 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "="
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (!isPropAssign) {
          const rhsNested = tryParseNestedFunction(tokens, i + 2, bodyEnd);
          if (rhsNested) {
            localClosureFns.set(tok.value, rhsNested);
            const retInfo = analyzeFunctionReturnsEnv(
              rhsNested,
              aliases,
              wrapped,
              localStrings,
              envReturningFns,
              bundleIndex,
            );
            if (mergeEnvReturnInfo(envReturningFns, tok.value, retInfo)) {
              changed = true;
            }
          } else {
            const classified = classifyDirectRhsAssignment(
              tokens,
              i + 2,
              bodyEnd,
              aliases,
              wrapped,
              localStrings,
              envReturningFns,
              bundleIndex,
            );
            if (classified.isAlias && !aliases.has(tok.value)) {
              aliases.add(tok.value);
              changed = true;
            }
            for (const prop of classified.wrappedPaths) {
              if (addWrappedPath(wrapped, tok.value, prop)) {
                changed = true;
              }
            }
          }
        }
      }
      // Track `<obj>.<prop> = <alias>` and `<obj>["<prop>"] = <alias>` (including `this.<prop> = <alias>`)
      // for local object mutation and cross-handler retention on outer objects / `this`.
      if (tok.kind === "ident") {
        const prev = tokens[i - 1];
        const isPropRead = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        const nextTok = tokens[i + 1];
        if (
          !isPropRead &&
          nextTok?.kind === "punct" &&
          (nextTok.value === "." || nextTok.value === "[")
        ) {
          const propAccess = matchMemberAccess(tokens, i + 1, bodyEnd, localStrings);
          if (
            propAccess &&
            propAccess.nextIdx + 1 < bodyEnd &&
            tokens[propAccess.nextIdx]?.kind === "punct" &&
            tokens[propAccess.nextIdx]?.value === "="
          ) {
            const classified = classifyDirectRhsAssignment(
              tokens,
              propAccess.nextIdx + 1,
              bodyEnd,
              aliases,
              wrapped,
              localStrings,
              envReturningFns,
              bundleIndex,
            );
            if (classified.isAlias) {
              if (addWrappedPath(wrapped, tok.value, propAccess.prop)) {
                changed = true;
              }
            }
            for (const subPath of classified.wrappedPaths) {
              if (addWrappedPath(wrapped, tok.value, `${propAccess.prop}${WRAPPED_PATH_SEP}${subPath}`)) {
                changed = true;
              }
            }
          }
        }
      }
      // Track monotonic constant string bindings: `const key = "db"` or `const key = "d" + "b"` (conflicting writes widen to `null`).
      if (
        tok.kind === "ident" &&
        i + 2 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "="
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (!isPropAssign) {
          const rhsEnd = findRhsExpressionEnd(tokens, i + 2, bodyEnd);
          const constVal = evalConstStringExpr(tokens, i + 2, rhsEnd, localStrings);
          if (constVal !== null) {
            if (mergeConstString(localStrings, tok.value, constVal)) {
              changed = true;
            }
          } else if (localStrings.has(tok.value)) {
            if (mergeConstString(localStrings, tok.value, null)) {
              changed = true;
            }
          }
        }
      }
      // `[..., env] = <wrappedRestArgs>` or `[e] = [env]` — track array destructuring.
      if (tok.kind === "punct" && tok.value === "[") {
        const closeBracket = findMatchingClose(tokens, i, "[", "]");
        if (
          closeBracket > i &&
          closeBracket + 2 < bodyEnd &&
          tokens[closeBracket + 1]?.kind === "punct" &&
          tokens[closeBracket + 1]?.value === "="
        ) {
          const classified = classifyDirectRhsAssignment(
            tokens,
            closeBracket + 2,
            bodyEnd,
            aliases,
            wrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (classified.wrappedPaths.length > 0) {
            const bound = bindArrayPatternWrappedPaths(
              tokens,
              i,
              closeBracket,
              classified.wrappedPaths,
              aliases,
              wrapped,
            );
            if (bound.bindsDb) return true;
            if (bound.changed) changed = true;
          }
        }
      }
      // `{ ... } = <alias>`, `{ env: e } = <wrappedObj>`, or `{ db } = getEnv()`
      if (tok.kind === "punct" && tok.value === "{") {
        const closeIdx = findMatchingClose(tokens, i, "{", "}");
        if (
          closeIdx > i &&
          closeIdx + 2 < bodyEnd &&
          tokens[closeIdx + 1]?.kind === "punct" &&
          tokens[closeIdx + 1]?.value === "="
        ) {
          const classified = classifyDirectRhsAssignment(
            tokens,
            closeIdx + 2,
            bodyEnd,
            aliases,
            wrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (classified.isAlias) {
            const inspected = inspectObjectPattern(tokens, i, closeIdx);
            if (inspected.bindsDb) return true;
            if (inspected.restAlias && !aliases.has(inspected.restAlias)) {
              aliases.add(inspected.restAlias);
              changed = true;
            }
          }
          for (const propPath of classified.wrappedPaths) {
            const bound = bindObjectPatternWrappedPath(
              tokens,
              i,
              closeIdx,
              propPath,
              aliases,
              wrapped,
            );
            if (bound.bindsDb) return true;
            if (bound.changed) changed = true;
          }
        }
      }

      // `opts = { env }` / `opts = { ctx: env }` / `services = { ...env }` / `arr = [env]` — track wrapped and spread aliases.
      if (
        tok.kind === "ident" &&
        i + 2 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "=" &&
        tokens[i + 2]?.kind === "punct" &&
        (tokens[i + 2]?.value === "{" || tokens[i + 2]?.value === "[")
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (!isPropAssign) {
          const classified = classifyDirectRhsAssignment(
            tokens,
            i + 2,
            bodyEnd,
            aliases,
            wrapped,
            localStrings,
          );
          if (classified.isAlias && !aliases.has(tok.value)) {
            aliases.add(tok.value);
            changed = true;
          }
          for (const prop of classified.wrappedPaths) {
            if (addWrappedPath(wrapped, tok.value, prop)) {
              changed = true;
            }
          }
        }
      }

      // `services = Object.assign({}, env)` — track shallow clones via Object.assign.
      if (
        tok.kind === "ident" &&
        i + 5 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "=" &&
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 2]?.value === "Object" &&
        tokens[i + 3]?.kind === "punct" &&
        tokens[i + 3]?.value === "." &&
        tokens[i + 4]?.kind === "ident" &&
        tokens[i + 4]?.value === "assign" &&
        tokens[i + 5]?.kind === "punct" &&
        tokens[i + 5]?.value === "("
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (!isPropAssign) {
          const closeAssign = findMatchingClose(tokens, i + 5, "(", ")");
          if (closeAssign > i + 5 && closeAssign < bodyEnd) {
            const assignArgs = splitTopLevelParams(tokens.slice(i + 6, closeAssign));
            const copiesAlias = assignArgs.some((a) =>
              exprResolvesToEnvAlias(a, aliases, wrapped, localStrings),
            );
            if (copiesAlias && !aliases.has(tok.value)) {
              aliases.add(tok.value);
              changed = true;
            }
          }
        }
      }

      // `alias2 = <alias>` or `alias2 = <wrappedObj>.<prop>` or `wrapped2 = <wrappedObj>`
      if (
        tok.kind === "ident" &&
        i + 2 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "=" &&
        tokens[i + 2]?.kind === "ident"
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (isPropAssign) continue;
        const rhsIdent = tokens[i + 2]!.value;
        const after = tokens[i + 3];
        if (
          aliases.has(rhsIdent) &&
          !(
            after?.kind === "punct" &&
            (after.value === "." || after.value === "?." || after.value === "[")
          )
        ) {
          if (!aliases.has(tok.value)) {
            aliases.add(tok.value);
            changed = true;
          }
        } else if (
          wrapped.has(rhsIdent) &&
          !(
            after?.kind === "punct" &&
            (after.value === "." || after.value === "?." || after.value === "[")
          )
        ) {
          let set = wrapped.get(tok.value);
          if (!set) {
            set = new Set();
            wrapped.set(tok.value, set);
          }
          for (const prop of wrapped.get(rhsIdent)!) {
            if (!set.has(prop)) {
              set.add(prop);
              changed = true;
            }
          }
        } else if (wrapped.has(rhsIdent)) {
          const chain = matchWrappedMemberChain(
            tokens,
            i + 3,
            bodyEnd,
            wrapped.get(rhsIdent)!,
            localStrings,
          );
          if (chain) {
            const afterProp = tokens[chain.nextIdx];
            const hasMore =
              afterProp?.kind === "punct" &&
              (afterProp.value === "." || afterProp.value === "?." || afterProp.value === "[");
            if (!hasMore) {
              if (chain.kind === "alias") {
                if (!aliases.has(tok.value)) {
                  aliases.add(tok.value);
                  changed = true;
                }
              } else {
                for (const rem of chain.remainingPaths) {
                  if (addWrappedPath(wrapped, tok.value, rem)) {
                    changed = true;
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Record any alias/wrapper assigned to outer module-level variables or `this` so sibling handlers see them.
  if (retainedOut) {
    for (const alias of aliases) {
      if (!initialAliases.has(alias) && !localDeclaredNames?.has(alias)) {
        retainedOut.aliases.add(alias);
      }
    }
    for (const [k, props] of wrapped) {
      if (k === "this" || !localDeclaredNames?.has(k)) {
        const initProps = initialWrapped.get(k);
        for (const p of props) {
          if (k === "this" || !initProps?.has(p)) {
            let target = retainedOut.wrapped.get(k);
            if (!target) {
              target = new Set();
              retainedOut.wrapped.set(k, target);
            }
            target.add(p);
          }
        }
      }
    }
  }

  // Identify variables that are unconditionally reassigned to a non-environment value at top level
  // (e.g. `let target = env; ...; target = ev; return target.db;`), so Pass 2 tracks those names
  // flow-sensitively instead of treating them as aliases for the entire lexical scope.
  const controlHeaderCloseParens = collectControlHeaderCloseParens(tokens, bodyStart, bodyEnd);
  const hasOuterBraces =
    bodyEnd - bodyStart >= 2 &&
    tokens[bodyStart]?.kind === "punct" &&
    tokens[bodyStart]?.value === "{" &&
    findMatchingClose(tokens, bodyStart, "{", "}") === bodyEnd - 1;
  const topBraceDepth = hasOuterBraces ? 1 : 0;

  const reassignedTargets = new Set<string>();
  {
    let bDepth = 0;
    let pDepth = 0;
    let kDepth = 0;
    for (let i = bodyStart; i < bodyEnd; i++) {
      const nested = tryParseNestedFunction(tokens, i, bodyEnd);
      if (nested) {
        i = nested.bodyEnd - 1;
        continue;
      }
      const t = tokens[i]!;
      if (t.kind === "punct") {
        if (t.value === "{") bDepth++;
        else if (t.value === "}") bDepth = Math.max(0, bDepth - 1);
        else if (t.value === "(") pDepth++;
        else if (t.value === ")") pDepth = Math.max(0, pDepth - 1);
        else if (t.value === "[") kDepth++;
        else if (t.value === "]") kDepth = Math.max(0, kDepth - 1);
        continue;
      }
      if (
        t.kind === "ident" &&
        (aliases.has(t.value) || wrapped.has(t.value)) &&
        i + 2 < bodyEnd &&
        tokens[i + 1]?.kind === "punct" &&
        tokens[i + 1]?.value === "="
      ) {
        const prev = tokens[i - 1];
        const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
        if (
          !isPropAssign &&
          isUnconditionalTopLevelPosition(
            tokens,
            i,
            bodyStart,
            bDepth - topBraceDepth,
            pDepth,
            kDepth,
            controlHeaderCloseParens,
          )
        ) {
          const classified = classifyDirectRhsAssignment(
            tokens,
            i + 2,
            bodyEnd,
            aliases,
            wrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (!classified.isAlias && classified.wrappedPaths.length === 0) {
            reassignedTargets.add(t.value);
          }
        }
      }
    }
  }

  const liveAliases = new Set<string>();
  for (const a of aliases) {
    if (!reassignedTargets.has(a) || initialAliases.has(a)) {
      liveAliases.add(a);
    }
  }
  const liveWrapped = new Map<string, Set<string>>();
  for (const [k, props] of wrapped) {
    if (!reassignedTargets.has(k)) {
      liveWrapped.set(k, new Set(props));
    } else if (initialWrapped.has(k)) {
      liveWrapped.set(k, new Set(initialWrapped.get(k)!));
    }
  }

  // Second pass: inspect direct accesses, helper calls, and recurse into nested functions and lexical blocks respecting shadowing.
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = bodyStart; i < bodyEnd; i++) {
    const parenIife = tryParseParenthesizedIife(tokens, i, bodyEnd);
    const nested = parenIife ? parenIife.fn : tryParseNestedFunction(tokens, i, bodyEnd);
    if (nested) {
      const iifeCallArgs =
        parenIife?.callArgs ?? extractInvocationArgsAt(tokens, nested.bodyEnd, bodyEnd);
      if (iifeCallArgs) {
        const iifeConstStrings = collectConstStringArgs(iifeCallArgs, localStrings);
        const iifeForwards = collectMatchedCallForwards(
          iifeCallArgs,
          liveAliases,
          liveWrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
        );
        for (const { argIdx, wrappedProp } of iifeForwards) {
          if (
            analyzeFunctionForEnvDb(
              nested,
              argIdx,
              bundleIndex,
              visited,
              wrappedProp,
              sharedRetained,
              retainedOut,
              iifeConstStrings,
            )
          ) {
            return true;
          }
        }
        // Check `(() => env)().db` / `(() => ({ env }))().env.db`
        const callOpenIdx = parenIife ? parenIife.skipEndIdx : nested.bodyEnd;
        if (tokens[callOpenIdx]?.kind === "punct" && tokens[callOpenIdx]?.value === "(") {
          const callCloseIdx = findMatchingClose(tokens, callOpenIdx, "(", ")");
          if (callCloseIdx > callOpenIdx && callCloseIdx < bodyEnd) {
            const retInfo = analyzeFunctionReturnsEnv(
              nested,
              liveAliases,
              liveWrapped,
              localStrings,
              envReturningFns,
              bundleIndex,
            );
            if (retInfo.isAlias) {
              const access = matchMemberAccess(tokens, callCloseIdx + 1, bodyEnd, localStrings);
              if (access?.prop === "db") return true;
            }
            for (const propPath of retInfo.wrappedPaths) {
              const matched = matchWrappedPath(tokens, callCloseIdx + 1, bodyEnd, propPath, localStrings);
              if (matched) {
                const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
                if (dbAccess?.prop === "db") return true;
              }
            }
          }
        }
      }
      const paramInfo = inspectNestedFunctionParams(
        nested.params,
        liveAliases,
        liveWrapped,
        localStrings,
        bundleIndex,
        visited,
        sharedRetained,
      );
      if (paramInfo.usesEnvDb) {
        return true;
      }
      const { innerAliases, innerWrapped } = filterShadowedEnv(
        liveAliases,
        liveWrapped,
        paramInfo.shadowed,
      );
      for (const a of paramInfo.extraInnerAliases) innerAliases.add(a);
      for (const [k, props] of paramInfo.extraInnerWrapped) {
        let set = innerWrapped.get(k);
        if (!set) {
          set = new Set();
          innerWrapped.set(k, set);
        }
        for (const p of props) set.add(p);
      }
      if (innerAliases.size > 0 || innerWrapped.size > 0) {
        const innerStrings = new Map(localStrings);
        for (const s of paramInfo.shadowed) innerStrings.delete(s);
        if (
          analyzeBodyRangeForEnvDb(
            tokens,
            nested.bodyStart,
            nested.bodyEnd,
            innerAliases,
            innerWrapped,
            bundleIndex,
            visited,
            innerStrings,
            undefined,
            undefined,
            sharedRetained,
          )
        ) {
          return true;
        }
      }
      i = (parenIife ? parenIife.skipEndIdx : nested.bodyEnd) - 1;
      continue;
    }

    const scopedBlock =
      tryParseForLoopScope(tokens, i, bodyEnd) ??
      tryParseCatchScope(tokens, i, bodyEnd) ??
      tryParseStatementBlockScope(tokens, i, bodyStart, bodyEnd);
    let forOfAliases: Set<string> | undefined;
    let forOfWrapped: Map<string, Set<string>> | undefined;
    if (scopedBlock?.forOfBinding) {
      const { lhsTokens, rhsStart, rhsEnd } = scopedBlock.forOfBinding;
      const rhsCls = classifyDirectRhsAssignment(
        tokens,
        rhsStart,
        rhsEnd,
        liveAliases,
        liveWrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
      );
      if (rhsCls.wrappedPaths.length > 0 && lhsTokens.length > 0) {
        for (const propPath of rhsCls.wrappedPaths) {
          const sepIdx = propPath.indexOf(WRAPPED_PATH_SEP);
          const idxSeg = sepIdx >= 0 ? propPath.slice(0, sepIdx) : propPath;
          const restPath = sepIdx >= 0 ? propPath.slice(sepIdx + 1) : "";
          const numIdx = Number(idxSeg);
          if (!Number.isInteger(numIdx) || numIdx < 0) continue;
          const firstLhs = lhsTokens[0]!;
          if (!restPath) {
            if (firstLhs.kind === "ident") {
              if (!forOfAliases) forOfAliases = new Set();
              forOfAliases.add(firstLhs.value);
            } else if (firstLhs.kind === "punct" && firstLhs.value === "{") {
              const closeObj = findMatchingClose(lhsTokens, 0, "{", "}");
              if (closeObj > 0) {
                const inspected = inspectObjectPattern(lhsTokens, 0, closeObj);
                if (inspected.bindsDb) return true;
                if (inspected.restAlias) {
                  if (!forOfAliases) forOfAliases = new Set();
                  forOfAliases.add(inspected.restAlias);
                }
              }
            }
          } else {
            if (firstLhs.kind === "ident") {
              if (!forOfWrapped) forOfWrapped = new Map();
              addWrappedPath(forOfWrapped, firstLhs.value, restPath);
            } else if (firstLhs.kind === "punct" && firstLhs.value === "{") {
              const closeObj = findMatchingClose(lhsTokens, 0, "{", "}");
              if (closeObj > 0) {
                if (!forOfAliases) forOfAliases = new Set();
                if (!forOfWrapped) forOfWrapped = new Map();
                const bound = bindObjectPatternWrappedPath(
                  lhsTokens,
                  0,
                  closeObj,
                  restPath,
                  forOfAliases,
                  forOfWrapped,
                );
                if (bound.bindsDb) return true;
              }
            }
          }
        }
      }
    }
    if (
      scopedBlock &&
      (shadowsAnyEnv(liveAliases, liveWrapped, scopedBlock.shadowed) ||
        Boolean(forOfAliases && forOfAliases.size > 0) ||
        Boolean(forOfWrapped && forOfWrapped.size > 0))
    ) {
      for (const [rStart, rEnd] of scopedBlock.unshadowedRanges) {
        if (
          rStart < rEnd &&
          analyzeBodyRangeForEnvDb(
            tokens,
            rStart,
            rEnd,
            liveAliases,
            liveWrapped,
            bundleIndex,
            visited,
            localStrings,
          )
        ) {
          return true;
        }
      }
      const { innerAliases, innerWrapped } = filterShadowedEnv(
        liveAliases,
        liveWrapped,
        scopedBlock.shadowed,
      );
      if (forOfAliases) {
        for (const a of forOfAliases) innerAliases.add(a);
      }
      if (forOfWrapped) {
        for (const [k, props] of forOfWrapped) {
          for (const p of props) addWrappedPath(innerWrapped, k, p);
        }
      }
      if (innerAliases.size > 0 || innerWrapped.size > 0) {
        const innerStrings = new Map(localStrings);
        for (const s of scopedBlock.shadowed) innerStrings.delete(s);
        for (const [rStart, rEnd] of scopedBlock.scopedRanges) {
          if (
            rStart < rEnd &&
            analyzeBodyRangeForEnvDb(
              tokens,
              rStart,
              rEnd,
              innerAliases,
              innerWrapped,
              bundleIndex,
              visited,
              innerStrings,
              undefined,
              undefined,
              sharedRetained,
              localCallbackFns,
            )
          ) {
            return true;
          }
        }
      }
      i = scopedBlock.endIdx - 1;
      continue;
    }

    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "{") braceDepth++;
      else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === "(") parenDepth++;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "[") bracketDepth++;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }

    // Update flow-sensitive alias state for unconditionally reassigned targets as Pass 2 advances.
    if (
      reassignedTargets.size > 0 &&
      tok.kind === "ident" &&
      reassignedTargets.has(tok.value) &&
      i + 2 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "="
    ) {
      const prev = tokens[i - 1];
      const isPropAssign = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      if (!isPropAssign) {
        const classified = classifyDirectRhsAssignment(
          tokens,
          i + 2,
          bodyEnd,
          liveAliases,
          liveWrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
        );
        const unconditional = isUnconditionalTopLevelPosition(
          tokens,
          i,
          bodyStart,
          braceDepth - topBraceDepth,
          parenDepth,
          bracketDepth,
          controlHeaderCloseParens,
        );
        if (classified.isAlias || classified.wrappedPaths.length > 0) {
          if (unconditional) {
            liveAliases.delete(tok.value);
            liveWrapped.delete(tok.value);
          }
          if (classified.isAlias) liveAliases.add(tok.value);
          for (const p of classified.wrappedPaths) addWrappedPath(liveWrapped, tok.value, p);
        } else if (unconditional) {
          liveAliases.delete(tok.value);
          liveWrapped.delete(tok.value);
        }
      }
    }

    // Inline array literal member access or iteration: `[env][0].db`, `[env].map(e => e.db...)`
    if (tok.kind === "punct" && tok.value === "[") {
      const closeArr = findMatchingClose(tokens, i, "[", "]");
      if (closeArr > i && closeArr < bodyEnd) {
        const arrSlice = tokens.slice(i, closeArr + 1);
        const arrPaths = findWrappedAliasPropsInArrayArg(
          arrSlice,
          liveAliases,
          liveWrapped,
          localStrings,
        );
        if (arrPaths.length > 0) {
          for (const propPath of arrPaths) {
            const matched = matchWrappedPath(tokens, closeArr + 1, bodyEnd, propPath, localStrings);
            if (matched) {
              const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
              if (dbAccess?.prop === "db") return true;
            }
          }
          if (
            closeArr + 3 < bodyEnd &&
            tokens[closeArr + 1]?.kind === "punct" &&
            tokens[closeArr + 1]?.value === "." &&
            tokens[closeArr + 2]?.kind === "ident" &&
            ARRAY_ITER_METHODS.has(tokens[closeArr + 2]!.value) &&
            tokens[closeArr + 3]?.kind === "punct" &&
            tokens[closeArr + 3]?.value === "("
          ) {
            const closeCall = findMatchingClose(tokens, closeArr + 3, "(", ")");
            if (closeCall > closeArr + 3 && closeCall < bodyEnd) {
              const iterArgs = splitTopLevelParams(tokens.slice(closeArr + 4, closeCall));
              const cbMap = collectCallbackArgs(iterArgs, bundleIndex, localCallbackFns);
              const cbFn = cbMap?.get(0);
              if (
                cbFn &&
                inspectArrayIterCallbackForEnvDb(
                  arrPaths,
                  cbFn,
                  bundleIndex,
                  visited,
                  sharedRetained,
                  retainedOut,
                  depth,
                )
              ) {
                return true;
              }
            }
          }
        }
      }
    }
    // Inline object literal member access: `{ ...env }.db`, `{ ...env }?.["db"]`, `{ worker: { env } }.worker.env.db`
    if (tok.kind === "punct" && tok.value === "{") {
      const closeObj = findMatchingClose(tokens, i, "{", "}");
      if (closeObj > i && closeObj < bodyEnd) {
        const objSlice = tokens.slice(i, closeObj + 1);
        const access = matchMemberAccess(tokens, closeObj + 1, bodyEnd, localStrings);
        if (
          access?.prop === "db" &&
          hasSpreadAliasInObjectLiteral(objSlice, liveAliases, liveWrapped)
        ) {
          return true;
        }
        const wrappedProps = findWrappedAliasPropsInObjectArg(
          objSlice,
          liveAliases,
          liveWrapped,
          localStrings,
        );
        for (const propPath of wrappedProps) {
          const matched = matchWrappedPath(tokens, closeObj + 1, bodyEnd, propPath, localStrings);
          if (matched) {
            const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
            if (dbAccess?.prop === "db") {
              return true;
            }
          }
        }
      }
    }
    // Parenthesized expression member access: `({ ...env }).db`, `(env).db`, `(Object.freeze(env)).db`, `({ env }).env.db`
    if (tok.kind === "punct" && tok.value === "(") {
      const closeParen = findMatchingClose(tokens, i, "(", ")");
      if (closeParen > i + 1 && closeParen < bodyEnd) {
        const nextTok = tokens[closeParen + 1];
        if (
          nextTok?.kind === "punct" &&
          (nextTok.value === "." || nextTok.value === "?." || nextTok.value === "[")
        ) {
          const classified = classifyDirectRhsAssignment(
            tokens,
            i,
            closeParen + 1,
            liveAliases,
            liveWrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (classified.isAlias) {
            const access = matchMemberAccess(tokens, closeParen + 1, bodyEnd, localStrings);
            if (access?.prop === "db") return true;
          }
          for (const propPath of classified.wrappedPaths) {
            const matched = matchWrappedPath(tokens, closeParen + 1, bodyEnd, propPath, localStrings);
            if (matched) {
              const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
              if (dbAccess?.prop === "db") return true;
            }
          }
        }
      }
    }
    // Inline `Promise.resolve(env).then(e => e.db...)`
    if (
      tok.kind === "ident" &&
      tok.value === "Promise" &&
      i + 3 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2]?.value === "resolve" &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3]?.value === "("
    ) {
      const closeCall = findMatchingClose(tokens, i + 3, "(", ")");
      if (
        closeCall > i + 3 &&
        closeCall + 3 < bodyEnd &&
        tokens[closeCall + 1]?.kind === "punct" &&
        tokens[closeCall + 1]?.value === "." &&
        tokens[closeCall + 2]?.kind === "ident" &&
        tokens[closeCall + 2]?.value === "then" &&
        tokens[closeCall + 3]?.kind === "punct" &&
        tokens[closeCall + 3]?.value === "("
      ) {
        const closeThen = findMatchingClose(tokens, closeCall + 3, "(", ")");
        if (closeThen > closeCall + 3 && closeThen < bodyEnd) {
          const resolvedCls = classifyDirectRhsAssignment(
            tokens,
            i,
            closeCall + 1,
            liveAliases,
            liveWrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          if (resolvedCls.isAlias || resolvedCls.wrappedPaths.length > 0) {
            const thenArgs = splitTopLevelParams(tokens.slice(closeCall + 4, closeThen));
            const cbMap = collectCallbackArgs(thenArgs, bundleIndex, localCallbackFns);
            const onFulfilled = cbMap?.get(0);
            if (onFulfilled) {
              if (
                resolvedCls.isAlias &&
                analyzeFunctionForEnvDb(
                  onFulfilled,
                  0,
                  bundleIndex,
                  visited,
                  undefined,
                  sharedRetained,
                  retainedOut,
                )
              ) {
                return true;
              }
              for (const propPath of resolvedCls.wrappedPaths) {
                if (
                  analyzeFunctionForEnvDb(
                    onFulfilled,
                    0,
                    bundleIndex,
                    visited,
                    propPath,
                    sharedRetained,
                    retainedOut,
                  )
                ) {
                  return true;
                }
              }
            }
          }
        }
      }
    }
    // Inline `Object.freeze(env).db` / `Object.seal(env).db` / `Object.preventExtensions(env).db`
    if (
      tok.kind === "ident" &&
      tok.value === "Object" &&
      i + 3 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      (tokens[i + 2]?.value === "freeze" ||
        tokens[i + 2]?.value === "seal" ||
        tokens[i + 2]?.value === "preventExtensions") &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3]?.value === "("
    ) {
      const closeCall = findMatchingClose(tokens, i + 3, "(", ")");
      if (closeCall > i + 3 && closeCall < bodyEnd) {
        const classified = classifyDirectRhsAssignment(
          tokens,
          i,
          closeCall + 1,
          liveAliases,
          liveWrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
        );
        if (classified.isAlias) {
          const access = matchMemberAccess(tokens, closeCall + 1, bodyEnd, localStrings);
          if (access?.prop === "db") return true;
        }
        for (const propPath of classified.wrappedPaths) {
          const matched = matchWrappedPath(tokens, closeCall + 1, bodyEnd, propPath, localStrings);
          if (matched) {
            const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
            if (dbAccess?.prop === "db") return true;
          }
        }
      }
    }
    // Inline `Reflect.get(env, "db")` / `Object.getOwnPropertyDescriptor(env, "db")`
    if (
      tok.kind === "ident" &&
      (tok.value === "Reflect" || tok.value === "Object") &&
      i + 3 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      ((tok.value === "Reflect" && tokens[i + 2]?.value === "get") ||
        (tok.value === "Object" && tokens[i + 2]?.value === "getOwnPropertyDescriptor")) &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3]?.value === "("
    ) {
      const closeCall = findMatchingClose(tokens, i + 3, "(", ")");
      if (closeCall > i + 3 && closeCall < bodyEnd) {
        const callArgs = splitTopLevelParams(tokens.slice(i + 4, closeCall));
        if (callArgs.length >= 2) {
          const targetCls = classifyDirectRhsAssignment(
            callArgs[0]!,
            0,
            callArgs[0]!.length,
            liveAliases,
            liveWrapped,
            localStrings,
            envReturningFns,
            bundleIndex,
          );
          const keyStr = resolveSingleConstString(callArgs[1]!, localStrings);
          if (targetCls.isAlias && keyStr === "db") {
            return true;
          }
        }
      }
    }
    // Inline `Object.assign({}, env).db` / `Object.assign({}, env)?.["db"]`
    if (
      tok.kind === "ident" &&
      tok.value === "Object" &&
      i + 3 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2]?.value === "assign" &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3]?.value === "("
    ) {
      const closeAssign = findMatchingClose(tokens, i + 3, "(", ")");
      if (closeAssign > i + 3 && closeAssign < bodyEnd) {
        const assignArgs = splitTopLevelParams(tokens.slice(i + 4, closeAssign));
        const copiesAlias = assignArgs.some((a) =>
          exprResolvesToEnvAlias(a, liveAliases, liveWrapped, localStrings),
        );
        if (copiesAlias) {
          const access = matchMemberAccess(tokens, closeAssign + 1, bodyEnd, localStrings);
          if (access?.prop === "db") {
            return true;
          }
        }
      }
    }
    if (tok.kind === "ident") {
      const prev = tokens[i - 1];
      const isMemberRead = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      if (!isMemberRead) {
        if (liveAliases.has(tok.value)) {
          // `<alias>.db`, `<alias>?.db`, `<alias>["db"]`, `<alias>?.["db"]`, `<alias>[CONST_KEY]`
          const access = matchMemberAccess(tokens, i + 1, bodyEnd, localStrings);
          if (access?.prop === "db") {
            return true;
          }
        }
        // `<wrappedObj>.<prop>.db`, `<wrappedObj>.<nested>.<prop>.db`, `<wrappedObj>?.["<prop>"]?.["db"]`, etc.
        if (liveWrapped.has(tok.value)) {
          for (const propPath of liveWrapped.get(tok.value)!) {
            const matched = matchWrappedPath(tokens, i + 1, bodyEnd, propPath, localStrings);
            if (matched) {
              const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
              if (dbAccess?.prop === "db") {
                return true;
              }
            }
          }
        }
      }
    }

    // Function or object-method call: `fnName(arg0, ...)` or `obj.methodName(arg0, ...)`
    if (
      tok.kind === "ident" &&
      i + 1 < bodyEnd &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const closeParen = findMatchingClose(tokens, i + 1, "(", ")");
      if (closeParen < 0 || closeParen >= bodyEnd) continue;

      // Check direct member access on env-returning calls: `getEnv().db`, `getCtx().env.db`, `identity(env).db`
      const callRet = resolveCallEnvReturn(
        tokens,
        i,
        closeParen,
        liveAliases,
        liveWrapped,
        localStrings,
        envReturningFns,
        bundleIndex,
      );
      if (callRet) {
        if (callRet.isAlias) {
          const access = matchMemberAccess(tokens, closeParen + 1, bodyEnd, localStrings);
          if (access?.prop === "db") return true;
        }
        for (const propPath of callRet.wrappedPaths) {
          const matched = matchWrappedPath(tokens, closeParen + 1, bodyEnd, propPath, localStrings);
          if (matched) {
            const dbAccess = matchMemberAccess(tokens, matched.nextIdx, bodyEnd, localStrings);
            if (dbAccess?.prop === "db") return true;
          }
        }
      }

      const args = splitTopLevelParams(tokens.slice(i + 2, closeParen));
      const prev = tokens[i - 1];
      const isMethodCall = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");

      // Handle `arr.map(e => e.db...)` / `arr.forEach(e => e.db...)` when `arr` wraps env elements.
      if (
        isMethodCall &&
        ARRAY_ITER_METHODS.has(tok.value) &&
        tokens[i - 2]?.kind === "ident" &&
        liveWrapped.has(tokens[i - 2]!.value)
      ) {
        const cbMap = collectCallbackArgs(args, bundleIndex, localCallbackFns);
        const cbFn = cbMap?.get(0);
        if (
          cbFn &&
          inspectArrayIterCallbackForEnvDb(
            liveWrapped.get(tokens[i - 2]!.value)!,
            cbFn,
            bundleIndex,
            visited,
            sharedRetained,
            retainedOut,
            depth,
          )
        ) {
          return true;
        }
      }

      // Handle `envPromise.then(e => e.db...)` when `envPromise` holds a resolved env / wrapped env.
      if (isMethodCall && tok.value === "then" && tokens[i - 2]?.kind === "ident") {
        const recv = tokens[i - 2]!.value;
        const cbMap = collectCallbackArgs(args, bundleIndex, localCallbackFns);
        const onFulfilled = cbMap?.get(0);
        if (onFulfilled) {
          if (
            liveAliases.has(recv) &&
            analyzeFunctionForEnvDb(
              onFulfilled,
              0,
              bundleIndex,
              visited,
              undefined,
              sharedRetained,
              retainedOut,
            )
          ) {
            return true;
          }
          if (liveWrapped.has(recv)) {
            for (const propPath of liveWrapped.get(recv)!) {
              if (
                analyzeFunctionForEnvDb(
                  onFulfilled,
                  0,
                  bundleIndex,
                  visited,
                  propPath,
                  sharedRetained,
                  retainedOut,
                )
              ) {
                return true;
              }
            }
          }
        }
      }

      const isConstructorCall = prev?.kind === "ident" && prev.value === "new";
      const isFnCallOrApply =
        isMethodCall && (tok.value === "call" || tok.value === "apply") && tokens[i - 2]?.kind === "ident";

      let effectiveArgs = args;
      let extraApplyForwards: Array<{ argIdx: number; wrappedProp?: string }> = [];
      if (isFnCallOrApply) {
        if (tok.value === "call") {
          effectiveArgs = args.slice(1);
        } else {
          // `fn.apply(thisArg, [arg0, arg1])` or `fn.apply(thisArg, arr)`
          const arrArg = args[1];
          if (arrArg && arrArg.length >= 2 && arrArg[0]!.kind === "punct" && arrArg[0]!.value === "[") {
            const closeArr = findMatchingClose(arrArg, 0, "[", "]");
            effectiveArgs =
              closeArr === arrArg.length - 1
                ? splitTopLevelParams(arrArg.slice(1, closeArr))
                : [];
          } else if (arrArg && arrArg.length === 1 && arrArg[0]!.kind === "ident" && liveWrapped.has(arrArg[0]!.value)) {
            effectiveArgs = [];
            for (const path of liveWrapped.get(arrArg[0]!.value)!) {
              const sepIdx = path.indexOf(WRAPPED_PATH_SEP);
              const idxSeg = sepIdx >= 0 ? path.slice(0, sepIdx) : path;
              const remPath = sepIdx >= 0 ? path.slice(sepIdx + 1) : undefined;
              const numIdx = Number(idxSeg);
              if (Number.isInteger(numIdx) && numIdx >= 0) {
                extraApplyForwards.push({ argIdx: numIdx, wrappedProp: remPath });
              }
            }
          } else {
            effectiveArgs = [];
          }
        }
      }

      const argConstStrings = collectConstStringArgs(effectiveArgs, localStrings);
      const argCallbacks = collectCallbackArgs(effectiveArgs, bundleIndex, localCallbackFns);

      // Check local closures capturing enclosing env aliases invoked with constant string arguments
      // (e.g. `const getter = (key) => env[key]; getter("db").exec(...)`).
      if (!isMethodCall && localClosureFns.has(tok.value) && argConstStrings && argConstStrings.size > 0) {
        const closureFn = localClosureFns.get(tok.value)!;
        const shadowed = collectBoundIdentifiers(closureFn.params);
        const { innerAliases, innerWrapped } = filterShadowedEnv(liveAliases, liveWrapped, shadowed);
        if (innerAliases.size > 0 || innerWrapped.size > 0) {
          const closureStrings = new Map(localStrings);
          for (const s of shadowed) closureStrings.delete(s);
          for (const [paramIdx, strVal] of argConstStrings) {
            const pToks = closureFn.params[paramIdx];
            if (pToks && pToks.length > 0 && pToks[0]!.kind === "ident") {
              closureStrings.set(pToks[0]!.value, strVal);
            }
          }
          const closureVisitKey = `closure:${tok.value}:${closureFn.bodyStart}-${closureFn.bodyEnd}#${[...argConstStrings.entries()].map(([k, v]) => `${k}=${v}`).join(",")}`;
          if (!visited.has(closureVisitKey)) {
            visited.add(closureVisitKey);
            if (
              analyzeBodyRangeForEnvDb(
                closureFn.tokens,
                closureFn.bodyStart,
                closureFn.bodyEnd,
                innerAliases,
                innerWrapped,
                bundleIndex,
                visited,
                closureStrings,
                undefined,
                undefined,
                sharedRetained,
                localCallbackFns,
              )
            ) {
              return true;
            }
          }
        }
      }

      const constStrSig = argConstStrings
        ? [...argConstStrings.entries()].map(([idx, v]) => `${idx}=${v}`).join(",")
        : "";
      const cbSig = argCallbacks
        ? [...argCallbacks.entries()]
            .map(([idx, fn]) => `${idx}:${fn.bodyStart}-${fn.bodyEnd}`)
            .join(",")
        : "";

      const matchedForwards = [
        ...collectMatchedCallForwards(
          effectiveArgs,
          liveAliases,
          liveWrapped,
          localStrings,
          envReturningFns,
          bundleIndex,
        ),
        ...extraApplyForwards,
      ];
      const hasSharedRetained = Boolean(
        sharedRetained && (sharedRetained.aliases.size > 0 || sharedRetained.wrapped.size > 0),
      );
      if (matchedForwards.length === 0 && !hasSharedRetained) continue;

      const candidates: Array<{ key: string; fn: ParsedFunction; className?: string }> = [];
      if (isFnCallOrApply) {
        const targetTok = tokens[i - 2]!;
        const beforeTarget = tokens[i - 3];
        if (
          beforeTarget?.kind === "punct" &&
          (beforeTarget.value === "." || beforeTarget.value === "?.") &&
          tokens[i - 4]?.kind === "ident"
        ) {
          const qualifiedKey = `${tokens[i - 4]!.value}.${targetTok.value}`;
          const exact = bundleIndex.byQualifiedName.get(qualifiedKey);
          if (exact) candidates.push({ key: qualifiedKey, fn: exact });
          if (candidates.length === 0) {
            const methods = bundleIndex.byMethodName.get(targetTok.value) ?? [];
            for (let m = 0; m < methods.length; m++) {
              candidates.push({ key: `*.${targetTok.value}#m${m}`, fn: methods[m]! });
            }
          }
        } else {
          const direct = bundleIndex.byName.get(targetTok.value);
          if (direct) candidates.push({ key: targetTok.value, fn: direct });
        }
      } else if (isMethodCall) {
        const receiver = tokens[i - 2];
        if (receiver?.kind === "ident") {
          const qualifiedKey = `${receiver.value}.${tok.value}`;
          const exact = bundleIndex.byQualifiedName.get(qualifiedKey);
          if (exact) {
            candidates.push({ key: qualifiedKey, fn: exact });
          }
        }
        if (candidates.length === 0) {
          const methods = bundleIndex.byMethodName.get(tok.value) ?? [];
          for (let m = 0; m < methods.length; m++) {
            candidates.push({ key: `*.${tok.value}#m${m}`, fn: methods[m]! });
          }
        }
      } else if (isConstructorCall) {
        const ctorKey = `${tok.value}.constructor`;
        const ctor = bundleIndex.byQualifiedName.get(ctorKey);
        if (ctor) {
          candidates.push({ key: ctorKey, fn: ctor, className: tok.value });
        }
        const direct = bundleIndex.byName.get(tok.value);
        if (direct) {
          candidates.push({ key: tok.value, fn: direct });
        }
      } else {
        const cbFn = localCallbackFns?.get(tok.value);
        if (cbFn) {
          candidates.push({ key: `cb:${tok.value}:${cbFn.bodyStart}-${cbFn.bodyEnd}`, fn: cbFn });
        }
        const direct = bundleIndex.byName.get(tok.value);
        if (direct) {
          candidates.push({ key: tok.value, fn: direct });
        }
      }

      if (matchedForwards.length === 0 && hasSharedRetained && sharedRetained) {
        const sharedSig = [
          ...[...sharedRetained.aliases].sort(),
          ...[...sharedRetained.wrapped.entries()]
            .filter(([k]) => k !== "this")
            .map(([k, v]) => `${k}:${[...v].sort().join(",")}`)
            .sort(),
        ].join("|");
        if (sharedSig) {
          const helperShared: RetainedEnvBindings = {
            aliases: new Set(sharedRetained.aliases),
            wrapped: new Map(
              [...sharedRetained.wrapped.entries()]
                .filter(([k]) => k !== "this")
                .map(([k, v]) => [k, new Set(v)]),
            ),
          };
          for (const candidate of candidates) {
            const visitKey = `${candidate.key}#shared#${sharedSig}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            if (
              analyzeFunctionForEnvDb(
                candidate.fn,
                -1,
                bundleIndex,
                visited,
                undefined,
                helperShared,
                retainedOut,
              )
            ) {
              return true;
            }
          }
        }
        continue;
      }

      for (const candidate of candidates) {
        for (const { argIdx, wrappedProp } of matchedForwards) {
          const visitKey = `${candidate.key}#${argIdx}#${wrappedProp ?? ""}#${constStrSig}#${cbSig}`;
          if (visited.has(visitKey)) continue;
          visited.add(visitKey);
          const callRetained: RetainedEnvBindings | undefined =
            candidate.className || retainedOut
              ? { aliases: new Set(), wrapped: new Map() }
              : undefined;
          if (
            analyzeFunctionForEnvDb(
              candidate.fn,
              argIdx,
              bundleIndex,
              visited,
              wrappedProp,
              undefined,
              callRetained,
              argConstStrings,
              argCallbacks,
              depth + 1,
            )
          ) {
            return true;
          }
          if (retainedOut && callRetained) {
            for (const a of callRetained.aliases) retainedOut.aliases.add(a);
            for (const [k, props] of callRetained.wrapped) {
              if (k === "this") continue;
              let target = retainedOut.wrapped.get(k);
              if (!target) {
                target = new Set();
                retainedOut.wrapped.set(k, target);
              }
              for (const p of props) target.add(p);
            }
          }
          // If a class constructor saved the environment onto `this.<field>`, inspect the class's
          // other methods with that `this` field bound (e.g. `new Store(env).create()`).
          if (candidate.className && callRetained && callRetained.wrapped.has("this")) {
            const thisFields = callRetained.wrapped.get("this")!;
            const classShared: RetainedEnvBindings = {
              aliases: new Set(),
              wrapped: new Map([["this", new Set(thisFields)]]),
            };
            const methods = bundleIndex.classMethods.get(candidate.className) ?? [];
            for (const method of methods) {
              if (method.name === "constructor") continue;
              const methodVisitKey = `${candidate.className}.${method.name}#this#${[...thisFields].sort().join(",")}`;
              if (visited.has(methodVisitKey)) continue;
              visited.add(methodVisitKey);
              if (
                analyzeFunctionForEnvDb(
                  method.fn,
                  -1,
                  bundleIndex,
                  visited,
                  undefined,
                  classShared,
                )
              ) {
                return true;
              }
            }
          }
        }
      }
    }
  }

  return false;
}

function analyzeFunctionForEnvDb(
  fn: ParsedFunction,
  envParamIndex: number,
  bundleIndex: BundleFunctionIndex,
  visited: Set<string>,
  wrappedProp?: string,
  sharedRetained?: RetainedEnvBindings,
  retainedOut?: RetainedEnvBindings,
  argConstStrings?: Map<number, string>,
  argCallbacks?: Map<number, ParsedFunction>,
  depth = 0,
): boolean {
  if (depth >= MAX_ANALYSIS_DEPTH || visited.size >= MAX_VISITED_STATES) {
    return false;
  }
  const aliases = new Set<string>();
  const wrapped = new Map<string, Set<string>>();
  const paramNames = collectBoundIdentifiers(fn.params);

  if (sharedRetained) {
    for (const a of sharedRetained.aliases) {
      if (!paramNames.has(a)) aliases.add(a);
    }
    for (const [k, props] of sharedRetained.wrapped) {
      if (k === "this" || !paramNames.has(k)) {
        wrapped.set(k, new Set(props));
      }
    }
  }

  const param = envParamIndex >= 0 ? fn.params[envParamIndex] : undefined;
  if (param && param.length > 0 && !(param[0]!.kind === "punct" && param[0]!.value === "...")) {
    const firstTok = param[0]!;
    if (wrappedProp !== undefined) {
      if (firstTok.kind === "ident") {
        let set = wrapped.get(firstTok.value);
        if (!set) {
          set = new Set();
          wrapped.set(firstTok.value, set);
        }
        set.add(wrappedProp);
      } else if (firstTok.kind === "punct" && firstTok.value === "{") {
        const closeIdx = findMatchingClose(param, 0, "{", "}");
        if (closeIdx > 0) {
          const bound = bindObjectPatternWrappedPath(
            param,
            0,
            closeIdx,
            wrappedProp,
            aliases,
            wrapped,
          );
          if (bound.bindsDb) return true;
        }
      } else if (firstTok.kind === "punct" && firstTok.value === "[") {
        const closeIdx = findMatchingClose(param, 0, "[", "]");
        if (closeIdx > 0) {
          const bound = bindArrayPatternWrappedPaths(
            param,
            0,
            closeIdx,
            [wrappedProp],
            aliases,
            wrapped,
          );
          if (bound.bindsDb) return true;
        }
      }
    } else {
      if (firstTok.kind === "ident") {
        aliases.add(firstTok.value);
      } else if (firstTok.kind === "punct" && firstTok.value === "{") {
        const closeIdx = findMatchingClose(param, 0, "{", "}");
        if (closeIdx > 0) {
          const inspected = inspectObjectPattern(param, 0, closeIdx);
          if (inspected.bindsDb) return true;
          if (inspected.restAlias) aliases.add(inspected.restAlias);
        }
      }
    }
  } else if (envParamIndex >= 0 && wrappedProp === undefined) {
    // Handle rest-parameter handlers such as `async slack(...args) { await args[1].db.exec(...); }`
    // or `async slack(ev, ...rest) { await rest[0].db.exec(...); }`.
    for (let pIdx = 0; pIdx <= envParamIndex && pIdx < fn.params.length; pIdx++) {
      const pToks = fn.params[pIdx]!;
      if (pToks[0]?.kind === "punct" && pToks[0]?.value === "..." && pToks[1]?.kind === "ident") {
        const restName = pToks[1]!.value;
        const offset = String(envParamIndex - pIdx);
        let set = wrapped.get(restName);
        if (!set) {
          set = new Set();
          wrapped.set(restName, set);
        }
        set.add(offset);
        break;
      }
    }
  }

  if (!fn.isArrow && envParamIndex >= 0 && !paramNames.has("arguments")) {
    const argPath =
      wrappedProp !== undefined
        ? `${envParamIndex}${WRAPPED_PATH_SEP}${wrappedProp}`
        : String(envParamIndex);
    addWrappedPath(wrapped, "arguments", argPath);
  }

  if (aliases.size === 0 && wrapped.size === 0) return false;

  let inheritedStrings: Map<string, string | null> | undefined;
  if (argConstStrings && argConstStrings.size > 0) {
    inheritedStrings = new Map(bundleIndex.constStrings);
    for (const [paramIdx, strVal] of argConstStrings) {
      const pToks = fn.params[paramIdx];
      if (pToks && pToks.length > 0 && pToks[0]!.kind === "ident") {
        inheritedStrings.set(pToks[0]!.value, strVal);
      }
    }
  }

  // Inspect default initializers on subsequent parameters that reference earlier bound parameters
  // (e.g. `function migrate(env, db = env.db) { return db.exec(...); }`).
  if (envParamIndex >= 0 && envParamIndex + 1 < fn.params.length) {
    const trailingParamInfo = inspectNestedFunctionParams(
      fn.params.slice(envParamIndex + 1),
      aliases,
      wrapped,
      inheritedStrings ?? bundleIndex.constStrings,
      bundleIndex,
      visited,
      sharedRetained,
    );
    if (trailingParamInfo.usesEnvDb) return true;
    for (const a of trailingParamInfo.extraInnerAliases) aliases.add(a);
    for (const [k, props] of trailingParamInfo.extraInnerWrapped) {
      for (const p of props) addWrappedPath(wrapped, k, p);
    }
  }

  const localDeclared = retainedOut
    ? new Set([
        ...paramNames,
        ...collectBlockLexicalBindings(
          fn.tokens,
          fn.tokens[fn.bodyStart]?.kind === "punct" && fn.tokens[fn.bodyStart]?.value === "{"
            ? fn.bodyStart + 1
            : fn.bodyStart,
          fn.tokens[fn.bodyStart]?.kind === "punct" && fn.tokens[fn.bodyStart]?.value === "{"
            ? fn.bodyEnd - 1
            : fn.bodyEnd,
        ),
      ])
    : undefined;

  let localCallbackFns: Map<string, ParsedFunction> | undefined;
  if (argCallbacks && argCallbacks.size > 0) {
    localCallbackFns = new Map();
    for (const [paramIdx, cbFn] of argCallbacks) {
      const pToks = fn.params[paramIdx];
      if (pToks && pToks.length > 0 && pToks[0]!.kind === "ident") {
        localCallbackFns.set(pToks[0]!.value, cbFn);
      }
    }
  }

  return analyzeBodyRangeForEnvDb(
    fn.tokens,
    fn.bodyStart,
    fn.bodyEnd,
    aliases,
    wrapped,
    bundleIndex,
    visited,
    inheritedStrings,
    retainedOut,
    localDeclared,
    sharedRetained,
    localCallbackFns,
    depth + 1,
  );
}

/**
 * Locates the `{ ... }` token range `[openBrace, closeBrace]` of the bundle's default-exported
 * Worker object literal (supporting `export default { ... }`, `export default name`, and
 * `export { name as default }` as emitted by Bun's bundler).
 */
function findDefaultExportObjectRange(bundleTokens: JsToken[]): [number, number] | null {
  const resolveNamedObjectLiteral = (varName: string): [number, number] | null => {
    for (let i = 0; i < bundleTokens.length; i++) {
      const tok = bundleTokens[i]!;
      if (
        tok.kind === "ident" &&
        (tok.value === "var" || tok.value === "const" || tok.value === "let") &&
        bundleTokens[i + 1]?.kind === "ident" &&
        bundleTokens[i + 1]?.value === varName &&
        bundleTokens[i + 2]?.kind === "punct" &&
        bundleTokens[i + 2]?.value === "="
      ) {
        let rhs = i + 3;
        while (bundleTokens[rhs]?.kind === "punct" && bundleTokens[rhs]?.value === "(") rhs++;
        if (bundleTokens[rhs]?.kind === "punct" && bundleTokens[rhs]?.value === "{") {
          const close = findMatchingClose(bundleTokens, rhs, "{", "}");
          if (close > rhs) return [rhs, close];
        }
      }
    }
    return null;
  };

  for (let i = bundleTokens.length - 1; i >= 0; i--) {
    const tok = bundleTokens[i]!;
    if (tok.kind !== "ident" || tok.value !== "export") continue;
    const next = bundleTokens[i + 1];
    // `export default { ... }` or `export default ident`
    if (next?.kind === "ident" && next.value === "default") {
      let rhs = i + 2;
      while (bundleTokens[rhs]?.kind === "punct" && bundleTokens[rhs]?.value === "(") rhs++;
      if (bundleTokens[rhs]?.kind === "punct" && bundleTokens[rhs]?.value === "{") {
        const close = findMatchingClose(bundleTokens, rhs, "{", "}");
        if (close > rhs) return [rhs, close];
      }
      if (bundleTokens[rhs]?.kind === "ident") {
        const resolved = resolveNamedObjectLiteral(bundleTokens[rhs]!.value);
        if (resolved) return resolved;
      }
    }
    // `export { localName as default }`
    if (next?.kind === "punct" && next.value === "{") {
      const close = findMatchingClose(bundleTokens, i + 1, "{", "}");
      if (close > i + 1) {
        for (let k = i + 2; k + 2 < close; k++) {
          if (
            bundleTokens[k]?.kind === "ident" &&
            bundleTokens[k + 1]?.kind === "ident" &&
            bundleTokens[k + 1]?.value === "as" &&
            bundleTokens[k + 2]?.kind === "ident" &&
            bundleTokens[k + 2]?.value === "default"
          ) {
            const resolved = resolveNamedObjectLiteral(bundleTokens[k]!.value);
            if (resolved) return resolved;
          }
        }
      }
    }
  }
  return null;
}

function extractWrappedBundledHandlers(
  bundleTokens: JsToken[],
  handlerName: string,
  envParamIndex: number,
  bundleIndex: BundleFunctionIndex,
): Array<{ parsed: ParsedFunction; envParamIndex: number }> {
  const exportRange = findDefaultExportObjectRange(bundleTokens);
  if (!exportRange) return [];
  const [objOpen, objClose] = exportRange;

  const results: Array<{ parsed: ParsedFunction; envParamIndex: number }> = [];
  const seen = new Set<string>();
  const addCandidate = (parsed: ParsedFunction, paramIdx: number) => {
    const key = `${parsed.bodyStart}:${parsed.bodyEnd}:${paramIdx}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ parsed, envParamIndex: paramIdx });
  };

  let propDepth = 0;
  let expectingProp = true;
  for (let i = objOpen + 1; i < objClose; i++) {
    const tok = bundleTokens[i]!;
    if (isOpenBrace(tok) || (tok.kind === "punct" && (tok.value === "(" || tok.value === "["))) {
      propDepth++;
      continue;
    }
    if (tok.kind === "punct" && (tok.value === "}" || tok.value === ")" || tok.value === "]")) {
      propDepth--;
      continue;
    }
    if (propDepth !== 0) continue;

    if (tok.kind === "punct" && tok.value === ",") {
      expectingProp = true;
      continue;
    }
    if (!expectingProp) continue;
    expectingProp = false;

    // Match top-level `handlerName: <expr>` or `"handlerName": <expr>` on the exported Worker object ONLY.
    const matchesName =
      (tok.kind === "ident" || tok.kind === "string") && tok.value === handlerName;
    if (!matchesName) continue;
    if (bundleTokens[i + 1]?.kind !== "punct" || bundleTokens[i + 1]?.value !== ":") continue;

    // Find end of property value expression at depth 0 (stopping at `,` or `objClose`).
    const exprStart = i + 2;
    let exprEnd = exprStart;
    let depth = 0;
    while (exprEnd < objClose) {
      const t = bundleTokens[exprEnd]!;
      if (isOpenBrace(t) || (t.kind === "punct" && (t.value === "(" || t.value === "["))) {
        depth++;
      } else if (t.kind === "punct" && (t.value === "}" || t.value === ")" || t.value === "]")) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && t.kind === "punct" && t.value === ",") {
        break;
      }
      exprEnd++;
    }
    if (exprEnd <= exprStart) continue;

    // Skip plain direct function literals (already analyzed via Function.prototype.toString).
    if (parseFunctionTokens(bundleTokens, exprStart)) continue;

    // Scan the wrapper/bind expression for `.bind(...)`, inline callback functions, and named helper references.
    for (let j = exprStart; j < exprEnd; j++) {
      const t = bundleTokens[j]!;
      // Inline function passed to wrapper: `withLogging(async (ev, env) => ...)`
      const nestedFn = tryParseNestedFunction(bundleTokens, j, exprEnd);
      if (nestedFn) {
        addCandidate(nestedFn, envParamIndex);
        j = nestedFn.bodyEnd - 1;
        continue;
      }
      // `handle.bind(thisArg, ...partialArgs)` or `obj.handle.bind(thisArg, ...partialArgs)`
      if (
        t.kind === "ident" &&
        bundleTokens[j + 1]?.kind === "punct" &&
        bundleTokens[j + 1]?.value === "." &&
        bundleTokens[j + 2]?.kind === "ident" &&
        bundleTokens[j + 2]?.value === "bind" &&
        bundleTokens[j + 3]?.kind === "punct" &&
        bundleTokens[j + 3]?.value === "("
      ) {
        const closeBind = findMatchingClose(bundleTokens, j + 3, "(", ")");
        if (closeBind > j + 3 && closeBind < exprEnd) {
          const bindArgs = splitTopLevelParams(bundleTokens.slice(j + 4, closeBind));
          const boundArgOffset = Math.max(0, bindArgs.length - 1);
          const adjustedIdx = envParamIndex + boundArgOffset;
          const prevDot = bundleTokens[j - 1];
          if (prevDot?.kind === "punct" && prevDot.value === "." && bundleTokens[j - 2]?.kind === "ident") {
            const qual = bundleIndex.byQualifiedName.get(`${bundleTokens[j - 2]!.value}.${t.value}`);
            if (qual) addCandidate(qual, adjustedIdx);
          }
          const direct = bundleIndex.byName.get(t.value);
          if (direct) addCandidate(direct, adjustedIdx);
          for (const method of bundleIndex.byMethodName.get(t.value) ?? []) {
            addCandidate(method, adjustedIdx);
          }
        }
        continue;
      }
      // Named function passed as argument to a higher-order wrapper: `withLogging(handle)`
      if (t.kind === "ident") {
        const after = bundleTokens[j + 1];
        const isCallTarget = after?.kind === "punct" && after.value === "(";
        if (!isCallTarget) {
          const prevDot = bundleTokens[j - 1];
          if (prevDot?.kind === "punct" && prevDot.value === "." && bundleTokens[j - 2]?.kind === "ident") {
            const qual = bundleIndex.byQualifiedName.get(`${bundleTokens[j - 2]!.value}.${t.value}`);
            if (qual) addCandidate(qual, envParamIndex);
          } else {
            const direct = bundleIndex.byName.get(t.value);
            if (direct) addCandidate(direct, envParamIndex);
          }
        }
      }
    }
  }
  return results;
}

/**
 * Inspects a validated `SlackWorker`'s handler functions (plus helper functions and object/class
 * methods in `bundleCode`) to determine whether any handler accesses the `env.db` binding.
 * Properly handles JavaScript regex literals, strings, template interpolations, destructuring,
 * aliases, expression-bodied arrows, cross-handler retained bindings, wrapped/bound handlers,
 * and method/helper forwarding without false positives on unrelated `.db` properties (e.g. `ev.db`).
 */
export function detectsWorkerDbBindingUsage(worker: SlackWorker, bundleCode = ""): boolean {
  const bundleTokens = bundleCode ? tokenizeJs(bundleCode) : [];
  const bundleIndex = bundleCode
    ? indexBundleFunctions(bundleCode)
    : {
        byName: new Map(),
        byQualifiedName: new Map(),
        byMethodName: new Map(),
        classMethods: new Map(),
        constStrings: new Map(),
      };

  const handlers: Array<{ parsed: ParsedFunction; envParamIndex: number }> = [];
  for (const [handlerName, envParamIndex] of HANDLER_ENV_PARAM_INDEX) {
    const fn = worker[handlerName];
    if (typeof fn !== "function") continue;
    const tokens = tokenizeJs(Function.prototype.toString.call(fn));
    const parsed = parseFunctionTokens(tokens, 0);
    if (parsed) {
      handlers.push({ parsed, envParamIndex });
    }
    if (bundleTokens.length > 0) {
      for (const wrappedCandidate of extractWrappedBundledHandlers(
        bundleTokens,
        handlerName,
        envParamIndex,
        bundleIndex,
      )) {
        handlers.push(wrappedCandidate);
      }
    }
  }

  const sharedRetained: RetainedEnvBindings = {
    aliases: new Set(),
    wrapped: new Map(),
  };

  for (let pass = 0; pass < 4; pass++) {
    const beforeAliases = sharedRetained.aliases.size;
    let beforeWrappedCount = 0;
    for (const s of sharedRetained.wrapped.values()) beforeWrappedCount += s.size;

    const visited = new Set<string>();
    for (const { parsed, envParamIndex } of handlers) {
      if (
        analyzeFunctionForEnvDb(
          parsed,
          envParamIndex,
          bundleIndex,
          visited,
          undefined,
          sharedRetained,
          sharedRetained,
        )
      ) {
        return true;
      }
    }

    let afterWrappedCount = 0;
    for (const s of sharedRetained.wrapped.values()) afterWrappedCount += s.size;
    if (
      sharedRetained.aliases.size === beforeAliases &&
      afterWrappedCount === beforeWrappedCount
    ) {
      break;
    }
  }

  return false;
}
