// `simt slice`: dispatch `start`, `finish`, and `abandon` for one tracker row or prompt slice.

import { CLI } from '../name.mjs';
import { EXIT, fail } from '../output/index.mjs';
import { commandRoot } from '../repo-root.mjs';
import { abandonSlice } from './slice-abandon.mjs';
import { finishSlice } from './slice-finish.mjs';
import {
  mainCheckout,
  places,
  readSliceRecord,
  recordPath,
  releaseSlice,
  resolveSlice,
  sliceSession,
  slugify,
} from './slice-shared.mjs';
import { startSlice } from './slice-start.mjs';

export {
  mainCheckout,
  places,
  readSliceRecord,
  recordPath,
  releaseSlice,
  resolveSlice,
  sliceSession,
};

export async function sliceCommand(sub, args, flags) {
  const root = commandRoot(flags);
  if (sub === 'start') {
    if (flags.dashdash === true) {
      const prompt = args[0];
      if (prompt === undefined || prompt === '') {
        return fail(`${CLI} slice start -- needs a prompt after --`, EXIT.USAGE, `run: ${CLI} slice start -- "<text>"`);
      }
      const id = flags.id ?? slugify(prompt);
      return startSlice(root, id, flags, prompt);
    }
    const id = args[0];
    if (!id) return fail(`${CLI} slice start needs a slice id`, EXIT.USAGE, `run: ${CLI} plan next`);
    return startSlice(root, id, flags, null);
  }
  if (sub === 'finish') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice finish needs a slice id`, EXIT.USAGE, `run: ${CLI} plan next`);
    return finishSlice(root, id, flags);
  }
  if (sub === 'abandon') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice abandon needs a slice id`, EXIT.USAGE, `run: ${CLI} plan next`);
    return abandonSlice(root, id, flags);
  }
  return fail(
    `unknown slice subcommand ${sub}`,
    EXIT.USAGE,
    `run: ${CLI} slice start <id>  |  ${CLI} slice finish <id>  |  ${CLI} slice abandon <id>`,
  );
}
