/** Буква или цифра (латиница, кириллица, цифры) — для проверки границ слова. */
const WORD_CHAR_REGEX = /[a-zA-Z0-9\u0400-\u04FF]/;

/**
 * Сообщение содержит ключевое слово как отдельное «слово», не как подстроку.
 * Например: "+" не совпадает с "+в", "+привет".
 */
export function messageMatchesKeywordAsWhole(keyword: string, message: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  const msg = message.trim().toLowerCase();
  let idx = msg.indexOf(kw);
  while (idx !== -1) {
    const charBefore = idx > 0 ? msg[idx - 1] : null;
    const charAfter = idx + kw.length < msg.length ? msg[idx + kw.length] : null;
    const wordCharBefore = charBefore != null && WORD_CHAR_REGEX.test(charBefore);
    const wordCharAfter = charAfter != null && WORD_CHAR_REGEX.test(charAfter);
    if (!wordCharBefore && !wordCharAfter) return true;
    idx = msg.indexOf(kw, idx + 1);
  }
  return false;
}
