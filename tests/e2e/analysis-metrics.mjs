// Reference annotations always come from the harness, never the worker.
function scores(hits, predicted, expected) {
  const precision = predicted ? hits / predicted : 0;
  const recall = expected ? hits / expected : 0;
  const f1 = predicted + expected ? 2 * hits / (predicted + expected) : 0;
  return { hits, predicted, expected, precision, recall, f1 };
}

export function points(actual, expected, toleranceUs) {
  const times = [...actual].sort((a,b) => a-b);
  const reference = [...expected].sort((a,b) => a-b);
  let i = 0, j = 0;
  const errors = [];
  while (i < times.length && j < reference.length) {
    const delta = times[i] - reference[j];
    if (delta < -toleranceUs) i++;
    else if (delta > toleranceUs) j++;
    else { errors.push(Math.abs(delta)); i++; j++; }
  }
  return { ...scores(errors.length, times.length, reference.length),
    maxErrorUs: errors.length ? Math.max(...errors) : null };
}

export function speechScore(actual, expected, durationUs) {
  let hits = 0, predicted = 0, reference = 0;
  for (let t = 10000; t < durationUs; t += 20000) {
    const contains = ([a,b]) => a <= t && t < b;
    const x = actual.some(contains), y = expected.some(contains);
    hits += Number(x && y);
    predicted += Number(x);
    reference += Number(y);
  }
  return scores(hits, predicted, reference);
}

export function charError(text, reference) {
  const chars = s => Array.from(s.replace(/[\p{P}\s]/gu, ''));
  const src = chars(text), dst = chars(reference);
  if (!dst.length) throw new Error('参考文本为空');
  let row = Array.from({ length: dst.length + 1 }, (_, i) => i);
  for (let i = 0; i < src.length; i++) {
    const next = [i+1];
    for (let j = 0; j < dst.length; j++) {
      next.push(Math.min(row[j] + Number(src[i] !== dst[j]), row[j+1] + 1, next[j] + 1));
    }
    row = next;
  }
  return row.at(-1) / dst.length;
}
