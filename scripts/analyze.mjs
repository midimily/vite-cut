import { parseArgs } from 'node:util';
import { analysisSession } from '../packages/concat-adapter/analysis.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  model: { type: 'string', default: 'base' }, progress: { type: 'boolean' },
} });
const [file, ...actions] = positionals;
if (!file) throw new Error('用法 npm run analyze -- 文件 [probe shots vad whisper beats framing] [--model base]');
const cancel = new AbortController();
process.once('SIGINT', () => cancel.abort());
try {
  const analyze = analysisSession([{ assetId: 'selected', file }]);
  const report = await analyze('selected', actions.length ? actions : ['probe'], {
    model: values.model, signal: cancel.signal,
    onEvent: msg => { if (values.progress) console.error(JSON.stringify(msg)); },
  });
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report.results).some(r => ['failed','unavailable'].includes(r.status))) process.exitCode = 1;
} catch (error) {
  console.error(cancel.signal.aborted ? '已取消本地分析' : error.message);
  process.exitCode = cancel.signal.aborted ? 130 : 1;
}
