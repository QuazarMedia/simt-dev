// The suite's process-level Git isolation.
//
// Every test file that creates a repository imports this, directly or through
// `fixture.mjs`, before it runs git. It removes identity variables, injected config,
// and repository selectors that could redirect a temporary fixture at the real
// checkout. Global and system config are pointed at `/dev/null`; a test that needs
// a global config sets it itself after this runs.
//
// This lives beside `fixture.mjs` rather than inside it because the files that spawn git
// directly do not import the fixture, and those were exactly the files that failed from
// a relocated checkout whose operator had signing configured.

const HOST_GIT_ENV = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$|^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;
const HOST_GIT_REPO_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_PREFIX',
]);
for (const name of Object.keys(process.env)) {
  if (HOST_GIT_ENV.test(name) || HOST_GIT_REPO_ENV.has(name)) delete process.env[name];
}
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';
