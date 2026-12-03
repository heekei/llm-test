import DOMPurify from 'dompurify';
import { Marked } from 'marked';

const marked = new Marked({
  breaks: true,
  gfm: true,
  renderer: {
    checkbox({ checked }) {
      return checked ? '[x] ' : '[ ] ';
    },
    image({ tokens }) {
      const text = this.parser.parseInline(tokens, this.parser.textRenderer);
      return this.text({ type: 'text', raw: text, text });
    },
  },
});

export function renderAnswer(markdown: string): string {
  const html = marked.parse(markdown, { async: false });
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p', 'br', 'hr', 'a', 'strong', 'b', 'em', 'i', 'del', 's', 'blockquote', 'pre', 'code',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    ALLOWED_ATTR: ['href', 'title', 'start', 'align'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
