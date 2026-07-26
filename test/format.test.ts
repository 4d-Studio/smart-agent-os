import { describe, expect, it } from 'vitest';
import { mdToTelegramHtml } from '../src/bot/format.js';

describe('mdToTelegramHtml', () => {
  it('converts bold, italic, inline code', () => {
    expect(mdToTelegramHtml('**Agents** are *workers* with `evals`')).toBe(
      '<b>Agents</b> are <i>workers</i> with <code>evals</code>',
    );
  });

  it('escapes HTML in text and code blocks', () => {
    expect(mdToTelegramHtml('a <tag> & ```x < y```')).toBe('a &lt;tag&gt; &amp; <pre>x &lt; y</pre>');
  });

  it('converts fenced blocks with language and headers', () => {
    expect(mdToTelegramHtml('## Title\n```ts\ncode\n```')).toBe('<b>Title</b>\n<pre>code</pre>');
  });

  it('converts links and leaves bare asterisks alone', () => {
    expect(mdToTelegramHtml('[docs](https://x.dev) 2*3')).toBe(
      '<a href="https://x.dev">docs</a> 2*3',
    );
  });

  it('does not apply emphasis inside inline code', () => {
    expect(mdToTelegramHtml('`a ** b`')).toBe('<code>a ** b</code>');
  });
});
