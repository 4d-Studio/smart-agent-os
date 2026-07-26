// Brains reply in markdown; Telegram renders none of it without a parse_mode.
// Convert the common markdown subset to Telegram HTML (the parse mode that
// tolerates unescaped ., -, ( better than MarkdownV2). Senders fall back to
// plain text if Telegram rejects the entities (BUGS #69).

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function mdToTelegramHtml(md: string): string {
  const out: string[] = [];
  // Fenced code blocks pass through as <pre> untouched by inline rules.
  const parts = md.split(/```(?:[a-zA-Z0-9_-]*\n)?/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? '';
    if (i % 2 === 1) {
      out.push(`<pre>${escapeHtml(part.replace(/\n$/, ''))}</pre>`);
      continue;
    }
    let text = escapeHtml(part);
    // inline code first so its contents skip the emphasis rules
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    // links: [label](url) — http(s) only
    text = text.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2">$1</a>',
    );
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    text = text.replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, '$1<i>$2</i>');
    text = text.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<i>$2</i>');
    // headers → bold line
    text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
    out.push(text);
  }
  return out.join('');
}
