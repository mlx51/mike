// The edit protocol carries literal Word text. Markdown-like punctuation and
// whitespace can be contractual content (including a blank signature line).
export function toWordText(value: string): string {
  const text = value.replace(/\r\n?/g, "\n");
  return text.match(/^```[^\n]*\n([\s\S]*?)\n```$/)?.[1] ?? text;
}
