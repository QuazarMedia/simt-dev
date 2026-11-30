import { parse as parseRegion } from '../projection/markers.mjs';

export function sourceLineFacts(source) {
  if (source === null || source.includes('\0')) return { lines: null, generated: false, hasGeneratedRegion: false };
  let lines = source.length > 0 && !source.endsWith('\n') ? 1 : 0;
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lines += 1;
  const generated = source.includes('simt:generated');
  const hasGeneratedRegion = source.includes('simt:begin') && parseRegion(source, 'html').status === 'ok';
  return { lines, generated, hasGeneratedRegion };
}
