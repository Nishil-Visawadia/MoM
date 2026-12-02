// Small shared text helpers (stopwords, tokenization).

export const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "from",
  "that", "this", "these", "those", "it", "its", "is", "are", "was", "were", "be", "been",
  "being", "as", "per", "vs", "during", "about", "into", "over", "under", "so", "but",
  "not", "no", "yes", "we", "they", "them", "he", "she", "you", "your", "our", "his",
  "her", "what", "which", "who", "whom", "when", "where", "why", "how", "all",
  "any", "some", "each", "other", "more", "most", "very", "also", "there", "here", "then",
  "than", "too", "can", "will", "would", "should", "could", "may", "might", "must", "had",
  "has", "have", "did", "does", "doing", "done", "just", "because", "if", "while", "after",
  "before", "out", "up", "down", "off", "once", "again", "further", "both", "same", "such",
]);

/** Lowercase word tokens. */
export function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9']+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Content words: length >= 3 and not stopwords. */
export function contentWords(s: string): string[] {
  return tokenize(s).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}
