const CJK_BIGRAM_STOP_WORDS = new Set([
  "一下", "么运", "什么", "你最", "你的", "你是", "你有", "哪一", "如何", "我的", "我是", "我最",
  "我有", "是否", "最喜", "有什", "查一", "欢什", "欢的", "的运", "的是", "请问", "用户", "怎么",
]);

export function memorySearchTokens(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];

  for (const match of normalized.matchAll(/[a-z0-9_]+/g)) {
    const token = match[0];
    if (token.length >= 2) tokens.push(token);
  }

  for (const match of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const characters = [...match[0]];
    if (characters.length === 2) {
      const token = characters.join("");
      if (!CJK_BIGRAM_STOP_WORDS.has(token)) tokens.push(token);
      continue;
    }
    for (let index = 0; index < characters.length - 1; index += 1) {
      const token = characters[index]! + characters[index + 1]!;
      if (!CJK_BIGRAM_STOP_WORDS.has(token)) tokens.push(token);
    }
  }

  const unique = [...new Set(tokens)];
  if (unique.length === 0) {
    const shortCjkQuery = normalized.trim().match(/^[\p{Script=Han}]{1,2}$/u)?.[0];
    if (shortCjkQuery) return [shortCjkQuery];
  }

  return unique.slice(0, 64);
}
