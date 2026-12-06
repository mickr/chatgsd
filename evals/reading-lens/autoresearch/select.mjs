export function select(scores, limit = 3) {
  if (!Array.isArray(scores) || scores.some((score) => !Number.isFinite(score) || score < 0 || score > 1)) throw new Error("Expected one probability per sentence");
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Expected a positive selection limit");
  const order = scores.map((score, index) => ({ score, index })).sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set(order.slice(0, limit).map(({ index }) => index));
  return scores.map((_, index) => selected.has(index));
}
