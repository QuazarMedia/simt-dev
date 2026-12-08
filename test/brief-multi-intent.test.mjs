import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindSubtaskAnchors } from '../src/brief/anchors.mjs';
import { decomposePrompt } from '../src/brief/decompose.mjs';
import { cardVerbs, classifySubtaskIntents, classifyTask, subtaskCommands } from '../src/brief/kind.mjs';
import { orderSubtasks } from '../src/brief/plan-graph.mjs';

const paths = ['src/index/map.mjs', 'src/brief/assemble.mjs', 'src/impact.mjs', 'README.md'];
const graph = {
  files: paths.map((path) => ({ path })),
  symbols: [],
  edges: [{ src: 'src/brief/assemble.mjs', dst: 'src/index/map.mjs', kind: 'import' }],
};

function tasksFor(prompt, index = graph) {
  return bindSubtaskAnchors(decomposePrompt(prompt), index);
}

test('classifies each clause, preserves the widest kind and selects declared commands once', () => {
  const prompt = 'Fix ranking in map.mjs, implement segmentation in assemble.mjs, refactor impact.mjs, and document README.md';
  const plan = classifySubtaskIntents(tasksFor(prompt));
  assert.equal(plan.kind, 'feature');
  assert.deepEqual(plan.tasks.map(({ intent }) => intent.kind), ['bugfix', 'feature', 'refactor', 'docs']);
  assert.ok(plan.obligations.includes('code:test'));
  assert.ok(plan.obligations.includes('artifact:validate'));
  const card = {
    lines: ['build', 'test', 'focused', 'lint', 'format', 'typecheck', 'deploy'].map((verb) => ({ verb, command: 'runner ' + verb })),
  };
  card.lines.push(card.lines[0]);
  const commands = subtaskCommands(plan.tasks, card);
  assert.deepEqual(commands.verbs, ['test', 'focused', 'lint', 'format', 'typecheck', 'build']);
  assert.deepEqual(commands.commands.find(({ verb }) => verb === 'build').subtasks, [2]);
  assert.equal(commands.commands.some(({ verb }) => verb === 'deploy'), false);
  assert.equal(commands.commands.filter(({ verb }) => verb === 'build').length, 1);
  assert.equal(classifyTask('Fix wording in README.md', { paths: ['README.md'] }).kind, 'bugfix');
});

test('a research, chore or writing task is its own kind with its own commands', () => {
  const kindOf = (task) => classifyTask(task).kind;
  assert.equal(kindOf('Investigate how the index handles a missing lockfile'), 'research');
  assert.equal(kindOf('Explore the retrieval pipeline before the change'), 'research');
  assert.equal(kindOf('check whether the cache ignores writes'), 'research');
  assert.equal(kindOf('Run the migration script on the staging database'), 'chore');
  assert.equal(kindOf('Build the release bundle and deploy it'), 'chore');
  assert.equal(kindOf('Clean up the build artifacts'), 'chore');
  assert.equal(kindOf('Call the REST API and check the response'), 'chore');
  assert.equal(kindOf('Write the plan for the retrieval change'), 'writing');
  assert.equal(kindOf('Update the plan for the release'), 'writing');
  assert.equal(kindOf('Update the README'), 'docs');
  assert.equal(kindOf('Draft the release announcement'), 'writing');
  assert.equal(kindOf('Polish the prose in the intro'), 'writing');
  // A word the new kinds share with an old one keeps the old reading.
  assert.equal(kindOf('Clean up the parser'), 'refactor');
  assert.equal(kindOf('Rewrite the parser'), 'refactor');
  assert.equal(kindOf('Write a background worker for the queue'), 'feature');
  // Words that only look like the new kinds.
  assert.equal(kindOf('feat(gates): run-tests.mjs aborts on first failure'), 'feature');
  assert.equal(kindOf('perf(embed): share one load and release the ONNX session'), 'feature');
  assert.equal(kindOf('docs(research): record the fine-tune end to end'), 'docs');
  assert.equal(kindOf('chore(plans): archive 10 finished plans and research docs'), 'chore');
  assert.equal(kindOf('Check the build logs for the deploy'), 'research');
  assert.equal(kindOf('Call the REST API and check the response'), 'chore');
  assert.equal(kindOf('feat(limits): the file-length trigger moves to 800'), 'feature');
  assert.equal(kindOf('Read the config once at startup'), 'feature');
  assert.equal(kindOf('Run the linter before the push'), 'chore');
  assert.equal(kindOf('Publish the npm package'), 'chore');
  // A document named as the target is a docs task; a document inside a noun phrase is
  // not.
  assert.equal(kindOf('Update the documents'), 'docs');
  assert.equal(kindOf('Update the document'), 'docs');
  assert.equal(kindOf('Document the API'), 'docs');
  assert.equal(kindOf('Document what to do when the cache is empty'), 'docs');
  assert.equal(kindOf('flag a slice id minted by two live documents'), 'feature');
  assert.equal(kindOf('file a research document under the day it was written'), 'feature');
  // The exact mined prompts, prefix and all.
  assert.equal(kindOf('feat(plan): file a research document under the day it was written'), 'feature');
  assert.equal(kindOf('feat(plan): flag a slice id minted by two live documents'), 'feature');
  assert.equal(kindOf('Add a document upload endpoint'), 'feature');
  assert.equal(kindOf('Update the document store'), 'feature');
  assert.equal(kindOf('Write the release notes'), 'writing');
  assert.deepEqual(cardVerbs('research'), ['test', 'lint']);
  assert.ok(cardVerbs('chore').includes('build'));
  assert.deepEqual(cardVerbs('writing'), cardVerbs('docs'));
});

test('orders producers before consumers with import and typed witnesses', () => {
  const taskGraph = {
    ...graph,
    symbolGraph: {
      edges: [
        { kind: 'contains', src: 'file:src/index/map.mjs', dst: 'sym:src/index/map.mjs#rank@1' },
        { kind: 'contains', src: 'file:src/brief/assemble.mjs', dst: 'sym:src/brief/assemble.mjs#assemble@1' },
        { kind: 'calls_symbol', src: 'sym:src/brief/assemble.mjs#assemble@1', dst: 'sym:src/index/map.mjs#rank@1' },
      ],
    },
  };
  const tasks = tasksFor('Implement segmentation in assemble.mjs, fix ranking in map.mjs, and document README.md');
  const schedule = orderSubtasks(tasks, taskGraph);
  assert.deepEqual(schedule.order, [2, 1, 3]);
  assert.deepEqual(schedule.dependencies.map(({ before, after }) => [before, after]), [[2, 1]]);
  assert.deepEqual(schedule.dependencies[0].witnesses.map(({ kind }) => kind).sort(), ['calls_symbol', 'import']);
});

test('binds explicit sequencing and exposes mutual dependencies without inventing an order', () => {
  const tasks = tasksFor('First, fix map.mjs. Then verify assemble.mjs before task 3. Finally document README.md.');
  assert.equal(tasks.length, 3);
  const schedule = orderSubtasks(tasks, {
    ...graph,
    edges: [...graph.edges, { kind: 'import', src: 'src/index/map.mjs', dst: 'src/brief/assemble.mjs' }],
  });
  assert.deepEqual(schedule.groups, [[1, 2], [3]]);
  assert.deepEqual(schedule.cycles, [[1, 2]]);
  assert.ok(schedule.dependencies.some(({ before, after, witnesses }) =>
    before === 2 && after === 3 && witnesses.some(({ marker }) => marker === 'before')));
  const named = tasksFor('Update map.mjs.\n\nAfter editing map.mjs, verify README.md.');
  assert.ok(orderSubtasks(named, { ...graph, edges: [] }).dependencies.some(({ before, after, witnesses }) =>
    before === 1 && after === 2 && witnesses.some(({ marker }) => marker === 'after')));
});
