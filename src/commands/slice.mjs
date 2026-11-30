// `simt slice`: dispatch `start`, `finish`, `abandon`, `status`, `block`, and `gc`.

import { CLI } from '../name.mjs';
import { EXIT, fail } from '../output/index.mjs';
import { commandRoot } from '../repo-root.mjs';
import { abandonSlice } from './slice-abandon.mjs';
import { handoffSlice, resumeSlice } from './slice-continuation.mjs';
import { finishSlice } from './slice-finish.mjs';
import { blockSlice, briefSlice, gcSlices, statusSlices } from './slice-ops.mjs';
import { syncSlice, verifySlice } from './slice-verify.mjs';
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
  if (sub === 'status') {
    return statusSlices(root, args[0] ?? null, flags);
  }
  if (sub === 'block') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice block needs a slice id`, EXIT.USAGE, `run: ${CLI} plan next`);
    return blockSlice(root, id, flags);
  }
  if (sub === 'gc') {
    return gcSlices(root, flags);
  }
  if (sub === 'brief') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice brief needs a slice id`, EXIT.USAGE, `run: ${CLI} plan next`);
    return briefSlice(root, id, flags);
  }
  if (sub === 'handoff') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice handoff needs a slice id`, EXIT.USAGE, `run: ${CLI} slice status`);
    return handoffSlice(root, id, flags);
  }
  if (sub === 'resume') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice resume needs a slice id`, EXIT.USAGE, `run: ${CLI} slice status`);
    return resumeSlice(root, id, flags);
  }
  if (sub === 'sync') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice sync needs a slice id`, EXIT.USAGE, `run: ${CLI} slice status`);
    return syncSlice(root, id, flags);
  }
  if (sub === 'verify') {
    const id = args[0];
    if (!id) return fail(`${CLI} slice verify needs a slice id`, EXIT.USAGE, `run: ${CLI} slice status`);
    return verifySlice(root, id, flags);
  }
  return fail(
    `unknown slice subcommand ${sub}`,
    EXIT.USAGE,
    `run: ${CLI} slice start <id>  |  ${CLI} slice finish <id>  |  ${CLI} slice abandon <id>  |  ${CLI} slice status  |  ${CLI} slice block <id>  |  ${CLI} slice gc`,
  );
}
