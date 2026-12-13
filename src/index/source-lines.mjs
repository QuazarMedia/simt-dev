import { MARKER_PREFIX } from '../name.mjs';
import { parse as parseRegion } from '../projection/markers.mjs';
import { fenceStates } from '../text/fences.mjs';

const GENERATED_MARK = `${MARKER_PREFIX}:generated`;
const GENERATED_HEADERS = new Set([`<!-- ${GENERATED_MARK} -->`, `# ${GENERATED_MARK}`]);

/**
 * Whether a line of the file is the provenance header `compose` writes, outside any code
 * fence. A comment, a docstring or a fenced sample that merely names the marker is not this
 * tool naming itself as the generator, and the file-length ceiling is the one thing the
 * exemption removes (ADR-320).
 */
function carriesGeneratedHeader(source) {
  if (!source.includes(GENERATED_MARK)) return false;
  const lines = source.split('\n');
  const { states } = fenceStates(lines);
  return lines.some((line, index) => states[index] === null && GENERATED_HEADERS.has(line.trim()));
}

export function sourceLineFacts(source) {
  if (source === null || source.includes('\0')) return { lines: null, generated: false, hasGeneratedRegion: false };
  let lines = source.length > 0 && !source.endsWith('\n') ? 1 : 0;
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lines += 1;
  const generated = carriesGeneratedHeader(source);
  const hasGeneratedRegion = source.includes('simt:begin') && parseRegion(source, 'html').status === 'ok';
  return { lines, generated, hasGeneratedRegion };
}
