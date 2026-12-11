import { git } from '../src/sys/git.mjs';

// `commit` spawns a detached `git maintenance run --auto` that ignores gc.auto=0 and rewrites the
// object store while the next fixture command reads it; eight concurrent builds lost objects in
// 11 of 24 runs with it and in none of 24 without (invalid object, Could not read <parent>, Error building trees).
export const fixtureCommit = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Retrieval Qualification',
  '-c', 'user.email=qualification@example.invalid', 'commit', '-qm'];

export async function commitFixture(root, message) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await git(root, [...fixtureCommit, message]);
    } catch (err) {
      if (attempt === 7 || !String(err?.stderr ?? '').includes('could not parse HEAD')) throw err;
      await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
    }
  }
}
