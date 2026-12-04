import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { highlightCodeLine, languageForPath } from './code-highlight.js';
import type { Line } from './lines.js';
import { SYNTAX, type SyntaxKind } from './palette.js';

/** Each piece of the line with the kind it is coloured as (`-`: no colour of its own), spaces left out. */
const kinds = (line: Line): string[] => line.flatMap((segment) => {
  if (segment.text.trim() === '') {
    return [];
  }
  const kind = (Object.keys(SYNTAX) as SyntaxKind[]).find((name) => SYNTAX[name].fg === segment.fg);
  return [`${kind ?? '-'}:${segment.text.trim()}`];
});

describe('code highlighting', () => {
  it('colours keywords, calls, strings, numbers, keys, punctuation and comments', () => {
    assert.deepEqual(kinds(highlightCodeLine('const total = sum(items, "x", 42); // why', 'ts')), [
      'keyword:const', '-:total', 'punctuation:=', 'function:sum', 'punctuation:(', '-:items', 'punctuation:,',
      'string:"x"', 'punctuation:,', 'number:42', 'punctuation:);', 'comment:// why',
    ]);
    assert.deepEqual(kinds(highlightCodeLine('{ name: "shelly", "version": 1 }', 'json')), [
      'punctuation:{', 'property:name', 'punctuation::', 'string:"shelly"', 'punctuation:,', 'property:"version"',
      'punctuation::', 'number:1', 'punctuation:}',
    ]);
  });

  it('keeps a keyword before a parenthesis a keyword', () => {
    assert.deepEqual(kinds(highlightCodeLine('if (ready) return', 'ts')).slice(0, 1), ['keyword:if']);
  });

  it('knows each family of comment, and block-comment lines', () => {
    assert.deepEqual(kinds(highlightCodeLine('x = 1  # note', 'py')).at(-1), 'comment:# note');
    assert.deepEqual(kinds(highlightCodeLine('select 1 -- note', 'sql')).at(-1), 'comment:-- note');
    assert.deepEqual(kinds(highlightCodeLine(' * @param id the user', 'ts')), ['comment:* @param id the user']);
    assert.deepEqual(kinds(highlightCodeLine('a /* b */', 'css')).at(-1), 'comment:/* b */');
    assert.deepEqual(kinds(highlightCodeLine('url = "http://x" ', 'ts')), ['-:url', 'punctuation:=', 'string:"http://x"']);
  });

  it('colours comments italic with a muted tone, and gives syntax colours a tone for 16-colour terminals', () => {
    const [comment] = highlightCodeLine('// note', 'ts');
    assert.equal(comment!.italic, true);
    assert.equal(comment!.tone, 'muted');
    assert.equal(highlightCodeLine('return', 'ts')[0]!.tone, 'accent');
  });

  it('colours markup tags, attributes and values, and leaves the text between them plain', () => {
    assert.deepEqual(kinds(highlightCodeLine('<a href="#bits" class=x>Bits</a> <!-- nav -->', 'html')), [
      'punctuation:<', 'tag:a', 'attribute:href', 'punctuation:=', 'string:"#bits"', 'attribute:class', 'punctuation:=',
      'attribute:x', 'punctuation:>', '-:Bits', 'punctuation:</', 'tag:a', 'punctuation:>', 'comment:<!-- nav -->',
    ]);
  });

  it('finds JSX tags in code, but not comparisons or generics', () => {
    assert.deepEqual(kinds(highlightCodeLine('return <Card user={user} wide />;', 'tsx')), [
      'keyword:return', 'punctuation:<', 'tag:Card', 'attribute:user', 'punctuation:={', '-:user', 'punctuation:}',
      'attribute:wide', 'punctuation:/>;',
    ]);
    assert.ok(kinds(highlightCodeLine('(<div>hi</div>)', 'jsx')).includes('tag:div'));
    assert.ok(!kinds(highlightCodeLine('if (a <b) {}', 'tsx')).some((kind) => kind.startsWith('tag:')));
    assert.ok(!kinds(highlightCodeLine('useState<string>(x)', 'ts')).some((kind) => kind.startsWith('tag:')));
  });

  it('leaves plain text and markdown alone, and keeps fenced diffs in tones', () => {
    assert.deepEqual(highlightCodeLine('if this then that', 'md'), [{ text: 'if this then that' }]);
    assert.equal(highlightCodeLine('+added', 'diff')[0]!.tone, 'success');
  });

  it('takes the language from a file name', () => {
    assert.equal(languageForPath('/a/b/Profile.tsx'), 'tsx');
    assert.equal(languageForPath('x.mjs'), 'js');
    assert.equal(languageForPath('build.PY'), 'py');
    assert.equal(languageForPath('/repo/Makefile'), 'makefile');
    assert.equal(languageForPath('Dockerfile.dev'), 'dockerfile');
    assert.equal(languageForPath('.zshrc'), 'sh');
    assert.equal(languageForPath('index.htm'), 'html');
    assert.equal(languageForPath('README'), '');
  });
});
