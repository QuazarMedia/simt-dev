/**
 * Structural, non-translatable page data. Visible copy lives in `locales/*.json` under matching ids.
 */

export const steps = [
  { id: "init", icon: "sparkles", command: "simt init --yes", hue: "ember" },
  { id: "index", icon: "network", command: "simt index", hue: "mint" },
  { id: "brief", icon: "compass", command: 'simt brief "<task>"', hue: "violet" },
  { id: "gate", icon: "shield-check", command: "simt gate --changed", hue: "gold" },
];

/**
 * Interactive task-brief scenarios. Each scenario highlights its own route in the code-graph
 * constellation and renders a realistic bounded packet.
 */
export const briefScenarios = [
  {
    id: "bugfix",
    icon: "bug",
    command: 'simt brief "fix failing token refresh"',
    budget: "1,180 / 2,048 tok",
    files: [
      "src/auth/refresh.ts:18-94",
      "src/auth/session-store.ts:40-88",
      "src/http/cookies.ts:12-46",
    ],
    tests: ["test/auth/refresh.test.ts", "test/auth/session-store.test.ts"],
    decisions: ["repo:ADR-014 — rotate refresh tokens atomically"],
    commands: ["npm run test -- test/auth/refresh.test.ts"],
  },
  {
    id: "feature",
    icon: "layers",
    command: 'simt brief "add webhook signature check"',
    budget: "1,340 / 2,048 tok",
    files: [
      "src/webhooks/verify.ts:1-64",
      "src/webhooks/router.ts:22-71",
      "src/crypto/hmac.ts:9-38",
    ],
    tests: ["test/webhooks/verify.test.ts"],
    decisions: ["repo:ADR-021 — constant-time HMAC verification at edge"],
    commands: ["npm run test -- test/webhooks/verify.test.ts"],
  },
  {
    id: "impact",
    icon: "git-branch",
    command: "simt impact src/auth/session.ts",
    budget: "920 / 2,048 tok",
    files: [
      "src/auth/session.ts -> 4 direct dependents",
      "src/middleware/require-auth.ts",
      "src/routes/account.ts",
    ],
    tests: ["test/auth/session.test.ts", "test/routes/account.test.ts"],
    decisions: ["simt:ADR-243 — bound symbol closure ranked first"],
    commands: ["simt gate --changed --precise"],
  },
];

/**
 * Graph nodes in the 520×340 constellation SVG. `scenarios` lists which scenario ids light each node.
 */
export const graphNodes = [
  { id: "n1", x: 76, y: 74, kind: "file", label: "refresh.ts", scenarios: ["bugfix"] },
  { id: "n2", x: 204, y: 58, kind: "file", label: "session.ts", scenarios: ["bugfix", "impact"] },
  { id: "n3", x: 332, y: 78, kind: "test", label: "refresh.test", scenarios: ["bugfix"] },
  { id: "n4", x: 444, y: 92, kind: "adr", label: "ADR-014", scenarios: ["bugfix"] },
  { id: "n5", x: 96, y: 174, kind: "file", label: "verify.ts", scenarios: ["feature"] },
  { id: "n6", x: 226, y: 168, kind: "file", label: "hmac.ts", scenarios: ["feature"] },
  { id: "n7", x: 356, y: 176, kind: "test", label: "verify.test", scenarios: ["feature"] },
  { id: "n8", x: 448, y: 196, kind: "adr", label: "ADR-021", scenarios: ["feature"] },
  { id: "n9", x: 120, y: 274, kind: "file", label: "require-auth", scenarios: ["impact"] },
  { id: "n10", x: 256, y: 268, kind: "file", label: "account.ts", scenarios: ["impact"] },
  { id: "n11", x: 382, y: 278, kind: "test", label: "account.test", scenarios: ["impact"] },
  { id: "n12", x: 148, y: 124, kind: "quiet", label: "metrics.ts", scenarios: [] },
  { id: "n13", x: 294, y: 126, kind: "quiet", label: "logger.ts", scenarios: [] },
  { id: "n14", x: 184, y: 222, kind: "quiet", label: "format.ts", scenarios: [] },
  { id: "n15", x: 318, y: 224, kind: "quiet", label: "cli.ts", scenarios: [] },
];

export const graphEdges = [
  { x1: 76, y1: 74, x2: 204, y2: 58, scenarios: ["bugfix"] },
  { x1: 204, y1: 58, x2: 332, y2: 78, scenarios: ["bugfix"] },
  { x1: 332, y1: 78, x2: 444, y2: 92, scenarios: ["bugfix"] },
  { x1: 96, y1: 174, x2: 226, y2: 168, scenarios: ["feature"] },
  { x1: 226, y1: 168, x2: 356, y2: 176, scenarios: ["feature"] },
  { x1: 356, y1: 176, x2: 448, y2: 196, scenarios: ["feature"] },
  { x1: 204, y1: 58, x2: 120, y2: 274, scenarios: ["impact"] },
  { x1: 120, y1: 274, x2: 256, y2: 268, scenarios: ["impact"] },
  { x1: 256, y1: 268, x2: 382, y2: 278, scenarios: ["impact"] },
  { x1: 148, y1: 124, x2: 294, y2: 126, scenarios: [] },
  { x1: 184, y1: 222, x2: 318, y2: 224, scenarios: [] },
  { x1: 204, y1: 58, x2: 294, y2: 126, scenarios: [] },
  { x1: 226, y1: 168, x2: 184, y2: 222, scenarios: [] },
];

export const gateCards = [
  { id: "agent", icon: "shield-alert", command: "simt agent-hooks install --yes", hue: "violet" },
  { id: "git", icon: "git-commit-horizontal", command: "simt hooks install --yes", hue: "ember" },
  { id: "evidence", icon: "file-check-2", command: "simt evidence", hue: "mint" },
];

export const loopStations = [
  { id: "test", icon: "flask-conical", hue: "mint" },
  { id: "record", icon: "receipt", hue: "gold" },
  { id: "learn", icon: "book-open-check", hue: "violet" },
  { id: "brief", icon: "sparkles", hue: "ember" },
];

export const surfaceTabs = [
  {
    id: "cli",
    icon: "terminal",
    command: "simt brief \"fix login\" && simt gate --changed",
    lines: [
      "$ simt why src/hooks/dispatcher.mjs",
      "GOVERNED  rules/core.md · ADR-004 · ADR-120",
      "TESTS     test/hooks.test.mjs · test/hooks-push.test.mjs",
      "REMEDY    run `node --test test/hooks.test.mjs`",
    ],
  },
  {
    id: "mcp",
    icon: "plug-zap",
    command: "simt mcp install --harness cursor --yes",
    lines: [
      "MCP stdio -> simt mcp (read-only JSON-RPC)",
      "tools:  brief · why · impact · status · rules_why · evidence",
      "policy: one logic, two doors — identical result to CLI",
      "guard:  zero network calls, zero implicit writes",
    ],
  },
  {
    id: "worktrees",
    icon: "git-fork",
    command: "simt slice start S14 --yes && simt studio",
    lines: [
      "$ simt slice start S14 --yes",
      "WORKTREE  .simt/worktrees/S14  branch: slice/S14",
      "BRIEF     packet seeded for disjoint lane files",
      "$ simt slice finish S14 --yes  # gate -> commit -> merge -> clean",
    ],
  },
];

export const ecosystems = [
  { label: "Node.js & TypeScript", group: "js" },
  { label: "React & Next.js", group: "js" },
  { label: "Vue · Svelte · Angular", group: "js" },
  { label: "Cloudflare Workers", group: "js" },
  { label: "Bun & Deno", group: "js" },
  { label: "Python & uv", group: "lang" },
  { label: "Rust & Cargo", group: "lang" },
  { label: "Go", group: "lang" },
  { label: "Gradle · Kotlin · Java", group: "lang" },
  { label: "Android & Wear OS", group: "mobile" },
  { label: "Swift & Xcode", group: "mobile" },
  { label: "Dart & Flutter", group: "mobile" },
  { label: ".NET C# & F#", group: "lang" },
  { label: "Ruby & Elixir", group: "lang" },
  { label: "PHP & C/C++", group: "lang" },
  { label: "Terraform & OpenTofu", group: "ops" },
  { label: "Docker & Compose", group: "ops" },
  { label: "Dev Containers", group: "ops" },
];

export const principles = [
  { id: "deterministic", icon: "cpu" },
  { id: "zeroDeps", icon: "feather" },
  { id: "preview", icon: "eye" },
  { id: "multiHarness", icon: "layers-3" },
  { id: "localFirst", icon: "hard-drive" },
  { id: "honestGates", icon: "check-check" },
];

export const installChannels = [
  {
    id: "npm",
    icon: "package",
    command: "npm i -g simt-dev",
    altCommand: "npm i -D simt-dev",
  },
  {
    id: "brew",
    icon: "beer",
    command: "brew install QuazarMedia/homebrew-tap/simt-dev",
    altCommand: null,
  },
  {
    id: "pypi",
    icon: "box",
    command: "pip install simt-dev",
    altCommand: 'pip install "simt-dev[node]"',
  },
  {
    id: "binary",
    icon: "download",
    command: "curl -fsSL https://github.com/QuazarMedia/simt-dev/releases/latest/download/install.sh | sh",
    altCommand: null,
  },
];

export const quickstartSteps = [
  { cmd: "simt init", key: "preview" },
  { cmd: "simt init --yes", key: "apply" },
  { cmd: "simt index", key: "index" },
  { cmd: 'simt brief "fix the failing login test"', key: "brief" },
];
