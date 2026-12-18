/**
 * History 虚拟路径 glob 纯函数：`*` 匹配单段内任意字符、`**` 匹配零或多段、`?` 匹配单字符；
 * 其余字符按字面量（不解释正则元字符、不支持字符类），匹配不区分大小写，不触碰真实文件系统。
 */

export interface CompiledHistoryGlob {
  readonly pattern: string;
  test(path: string): boolean;
}

export function compileHistoryGlob(pattern: string): CompiledHistoryGlob {
  const patternSegments = splitGlobPath(pattern);
  const regexps = compileSegments(patternSegments);
  return {
    pattern,
    test(path: string): boolean {
      return matchSegments(splitGlobPath(path), patternSegments, regexps);
    },
  };
}

export function matchHistoryGlob(path: string, pattern: string): boolean {
  return compileHistoryGlob(pattern).test(path);
}

export function matchHistoryGlobSegments(
  pathSegments: readonly string[],
  patternSegments: readonly string[],
): boolean {
  return matchSegments(pathSegments, patternSegments, compileSegments(patternSegments));
}

function compileSegments(patternSegments: readonly string[]): Array<RegExp | null> {
  return patternSegments.map((segment) => (segment === "**" ? null : compileSegment(segment)));
}

function matchSegments(
  pathSegments: readonly string[],
  patternSegments: readonly string[],
  regexps: ReadonlyArray<RegExp | null>,
): boolean {
  let pathIndex = 0;
  let patternIndex = 0;
  let starPatternIndex = -1;
  let starPathIndex = 0;
  while (pathIndex < pathSegments.length) {
    if (patternSegments[patternIndex] === "**") {
      starPatternIndex = patternIndex;
      starPathIndex = pathIndex;
      patternIndex += 1;
      continue;
    }
    const regexp = regexps[patternIndex];
    if (regexp && regexp.test(pathSegments[pathIndex]!)) {
      pathIndex += 1;
      patternIndex += 1;
      continue;
    }
    if (starPatternIndex < 0) return false;
    starPathIndex += 1;
    pathIndex = starPathIndex;
    patternIndex = starPatternIndex + 1;
  }
  while (patternSegments[patternIndex] === "**") patternIndex += 1;
  return patternIndex === patternSegments.length;
}

function compileSegment(segment: string): RegExp {
  let source = "^";
  for (const char of segment) {
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else source += escapeRegExp(char);
  }
  return new RegExp(`${source}$`, "iu");
}

function splitGlobPath(path: string): string[] {
  if (path === "" || path === "/") return [];
  const segments = path.split("/");
  if (segments[0] === "") segments.shift();
  return segments;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
