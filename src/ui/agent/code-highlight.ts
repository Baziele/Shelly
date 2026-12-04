import * as nodePath from 'node:path';
import { seg, type Line, type Segment } from './lines.js';
import { SYNTAX, type SyntaxKind } from './palette.js';

/*
 * A deliberately small highlighter for code blocks and diffs: comments,
 * strings, numbers, keywords, calls, keys and punctuation, plus tags and
 * attributes in markup, one line at a time. It costs next to nothing and
 * works for any language; tree-sitter would be exact but only ships parsers
 * for a few languages and needs a worker (measured: ~0.75 s to the first
 * highlight and ~55 MB more memory).
 */

const KEYWORDS = new Set([
  // Shared by most C-like languages, Python, Rust, Go, shell.
  'if', 'else', 'elif', 'fi', 'then', 'for', 'while', 'do', 'done', 'case', 'esac', 'in', 'return', 'break', 'continue',
  'function', 'fn', 'func', 'def', 'class', 'struct', 'enum', 'interface', 'type', 'impl', 'trait', 'module', 'package',
  'import', 'export', 'from', 'as', 'use', 'mod', 'pub', 'let', 'const', 'var', 'mut', 'static', 'new', 'this', 'self',
  'super', 'extends', 'implements', 'async', 'await', 'yield', 'try', 'catch', 'finally', 'throw', 'throws', 'raise',
  'except', 'with', 'match', 'switch', 'default', 'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'nil',
  'void', 'public', 'private', 'protected', 'readonly', 'echo', 'local', 'lambda', 'and', 'or', 'not', 'is', 'of',
  'typeof', 'instanceof', 'go', 'defer', 'select', 'chan', 'where', 'loop', 'unsafe', 'extern', 'crate', 'sudo',
]);

const HASH_COMMENT_LANGUAGES = new Set([
  'sh', 'bash', 'zsh', 'fish', 'shell', 'console', 'python', 'py', 'ruby', 'rb', 'yaml', 'yml', 'toml', 'perl', 'r',
  'make', 'makefile', 'dockerfile', 'conf', 'ini', 'nix', 'elixir', 'ex', 'powershell', 'ps1',
]);
const DASH_COMMENT_LANGUAGES = new Set(['sql', 'lua', 'haskell', 'hs']);
const PLAIN_LANGUAGES = new Set(['text', 'txt', 'plain', 'output', 'md', 'markdown', 'log', 'csv']);
const MARKUP_LANGUAGES = new Set(['html', 'htm', 'xhtml', 'xml', 'svg', 'vue', 'svelte', 'astro', 'plist', 'xaml']);
/** Code that may hold JSX tags. */
const JSX_LANGUAGES = new Set(['jsx', 'tsx', 'js', 'javascript', 'mjs', 'cjs']);
/** Languages with `/* … *\/` comments (the rest of a C-like family too). */
const BLOCK_COMMENT_LANGUAGES = new Set([
  'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'java', 'kt', 'kts', 'swift', 'go', 'rs', 'rust', 'js', 'jsx', 'ts', 'tsx',
  'javascript', 'typescript', 'mjs', 'cjs', 'mts', 'cts', 'css', 'scss', 'less', 'scala', 'dart', 'php', 'zig', 'groovy',
]);

/** Fence names and file extensions that name the same language. */
const ALIASES: Record<string, string> = {
  javascript: 'js', typescript: 'ts', mts: 'ts', cts: 'ts', mjs: 'js', cjs: 'js', python: 'py', ruby: 'rb',
  shell: 'sh', zsh: 'sh', bash: 'sh', yml: 'yaml', htm: 'html', markdown: 'md', rust: 'rs',
};

/** The language of a file, for highlighting, from its name: `ts` for `a.ts`, `makefile` for `Makefile`. */
export const languageForPath = (path: string): string => {
  const name = nodePath.basename(path).toLowerCase();
  if (name === 'makefile' || name === 'gnumakefile') {
    return 'makefile';
  }
  if (name === 'dockerfile' || name.startsWith('dockerfile.')) {
    return 'dockerfile';
  }
  if (name.startsWith('.') && !name.slice(1).includes('.')) {
    // `.bashrc`, `.zshrc`, `.env`: shell-like.
    return 'sh';
  }
  const extension = nodePath.extname(name).slice(1);
  return ALIASES[extension] ?? extension;
};

const TOKEN = /(\s+)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b|\b0x[\da-f]+\b)|([A-Za-z_$][\w$]*)|(<\/?(?=[A-Za-z])|(?:(?!<\/?[A-Za-z])[{}()[\];,.:=<>+\-*/%!?&|^~@])+)|(.)/gi;

const commentMarkers = (language: string): string[] => {
  if (HASH_COMMENT_LANGUAGES.has(language)) {
    return ['#'];
  }
  if (DASH_COMMENT_LANGUAGES.has(language)) {
    return ['--'];
  }
  const markers = ['//'];
  if (BLOCK_COMMENT_LANGUAGES.has(language)) {
    markers.push('/*');
  }
  if (language === '' || language === 'text') {
    markers.push('#');
  }
  return markers;
};

const commentStart = (line: string, language: string): number => {
  const markers = commentMarkers(language);
  // A line inside a `/** … */` block: ` * text` or ` */`.
  if (markers.includes('/*') && /^\s*\*(?:\s|\/|$)/.test(line)) {
    return line.search(/\*/);
  }
  // A marker inside a string does not start a comment; a rough check is enough here.
  let quote: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    for (const marker of markers) {
      // `#` mid-word (`a#b`, `${#x}`) is not a comment in shell.
      if (line.startsWith(marker, index) && (marker !== '#' || index === 0 || /\s/.test(line[index - 1]!))) {
        return index;
      }
    }
  }
  return -1;
};

const styled = (text: string, kind: SyntaxKind | undefined): Segment => {
  if (!kind) {
    return seg(text);
  }
  const style = SYNTAX[kind];
  return { text, fg: style.fg, ...(style.tone ? { tone: style.tone } : {}), ...(style.italic ? { italic: true } : {}) };
};

/** Neighbours of the same style merged, so the text buffer gets few chunks. */
const merge = (segments: readonly Segment[]): Segment[] => segments.reduce<Segment[]>((merged, segment) => {
  const last = merged.at(-1);
  if (last && last.fg === segment.fg && last.tone === segment.tone && last.italic === segment.italic) {
    merged[merged.length - 1] = { ...last, text: last.text + segment.text };
  } else {
    merged.push(segment);
  }
  return merged;
}, []);

const highlightDiffLine = (line: string): Line => {
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return [seg(line, 'success')];
  }
  if (line.startsWith('-') && !line.startsWith('---')) {
    return [seg(line, 'error')];
  }
  if (line.startsWith('@@')) {
    return [seg(line, 'accent')];
  }
  return [seg(line, 'muted')];
};

/** Markup (HTML, XML, Vue): tags, attribute names and values; text between tags stays plain. */
const MARKUP_TOKEN = /(<!--.*?(?:-->|$))|(<\/?|\/?>)|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?)|([A-Za-z_:][\w:.-]*)|(\s+)|(=)|([^<>"'\sA-Za-z_:=]+|.)/g;

const highlightMarkupLine = (line: string): Segment[] => {
  const segments: Segment[] = [];
  // A line that starts mid-tag (an attribute on its own row) reads as inside one.
  let inTag = /^\s*[A-Za-z_:][\w:.-]*=/.test(line);
  let expectName = false;
  for (const match of line.matchAll(MARKUP_TOKEN)) {
    const [text, comment, bracket, string, name, space] = match;
    if (comment !== undefined) {
      segments.push(styled(text, 'comment'));
    } else if (bracket !== undefined) {
      segments.push(styled(text, 'punctuation'));
      inTag = bracket.startsWith('<');
      expectName = inTag;
    } else if (!inTag) {
      segments.push(seg(text));
    } else if (expectName && name !== undefined) {
      segments.push(styled(text, 'tag'));
      expectName = false;
    } else if (name !== undefined) {
      segments.push(styled(text, 'attribute'));
    } else if (string !== undefined) {
      segments.push(styled(text, 'string'));
    } else if (space !== undefined) {
      segments.push(seg(text));
    } else {
      segments.push(styled(text, 'punctuation'));
    }
  }
  return segments;
};

/** What a token before `<` must be for the `<` to open a JSX tag rather than compare. */
const ENDS_VALUE = /[\w$)\]]$/;

const highlightCode = (code: string, language: string): Segment[] => {
  const jsx = JSX_LANGUAGES.has(language);
  const segments: Segment[] = [];
  const tokens = [...code.matchAll(TOKEN)];
  let previous = '';
  let tag: 'name' | 'attributes' | undefined;
  /** Braces open inside a JSX tag: `{…}` there is code again. */
  let braces = 0;
  // For each token, the text of the next one that is not space: found once, back to front.
  const nextText: string[] = new Array(tokens.length);
  let following = '';
  for (let at = tokens.length - 1; at >= 0; at--) {
    nextText[at] = following;
    if (tokens[at]![1] === undefined) {
      following = tokens[at]![0];
    }
  }
  tokens.forEach((match, index) => {
    const [text, space, string, number, word, punctuation] = match;
    if (space !== undefined) {
      segments.push(seg(text));
      return;
    }
    // The next token that is not space.
    const next = (): string => nextText[index]!;
    if (string !== undefined) {
      segments.push(styled(text, !tag && next().startsWith(':') ? 'property' : 'string'));
    } else if (number !== undefined) {
      segments.push(styled(text, 'number'));
    } else if (word !== undefined) {
      if (tag === 'name') {
        segments.push(styled(text, 'tag'));
        tag = 'attributes';
      } else if (tag === 'attributes' && braces === 0) {
        segments.push(styled(text, 'attribute'));
      } else if (KEYWORDS.has(word)) {
        segments.push(styled(text, 'keyword'));
      } else if (next().startsWith('(')) {
        segments.push(styled(text, 'function'));
      } else if (next().startsWith(':') && !next().startsWith('::')) {
        segments.push(styled(text, 'property'));
      } else {
        segments.push(seg(text));
      }
    } else if (punctuation !== undefined) {
      const afterValue = ENDS_VALUE.test(previous) && !KEYWORDS.has(previous);
      const opensTag = jsx && !tag && (punctuation === '</' || (punctuation === '<' && !afterValue)) && /^[A-Za-z]/.test(code.slice(match.index + text.length));
      if (opensTag) {
        tag = 'name';
        braces = 0;
      } else if (tag) {
        for (const char of punctuation) {
          braces += char === '{' ? 1 : char === '}' ? -1 : 0;
        }
        braces = Math.max(0, braces);
        if (braces === 0 && /^\}*\/?>/.test(punctuation)) {
          tag = undefined;
        }
      }
      segments.push(styled(text, 'punctuation'));
    } else {
      segments.push(seg(text));
    }
    previous = text;
  });
  return segments;
};

/**
 * One line of code as styled segments. `language` is a fence's info word or
 * a file's language (`languageForPath`), lowercased. Plain identifiers and
 * prose get no colour of their own.
 */
export const highlightCodeLine = (line: string, language: string): Line => {
  if (language === 'diff' || language === 'patch') {
    return highlightDiffLine(line);
  }
  if (PLAIN_LANGUAGES.has(language)) {
    return [seg(line)];
  }
  if (MARKUP_LANGUAGES.has(language)) {
    return merge(highlightMarkupLine(line));
  }

  const comment = commentStart(line, language);
  const code = comment >= 0 ? line.slice(0, comment) : line;
  const segments = highlightCode(code, language);
  if (comment >= 0) {
    segments.push(styled(line.slice(comment), 'comment'));
  }
  return merge(segments);
};
