import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'totedb-sample-'));
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const sample = fileURLToPath(new URL('./night-train.json', import.meta.url));
const db = join(dir, 'sample.sqlite');
function run(...args) {
  return execFileSync(process.execPath, [cli, ...args, '--db', db], { encoding: 'utf8' });
}
try {
  const project = JSON.parse(run('project', 'create', '--workspace', 'Samples', '--name', 'Field guide'));
  const projectArg = ['--project', project.id];
  assert.equal(JSON.parse(run('validate', sample, '--provider', 'openai')).messages, 4);
  const importArgs = ['import', 'openai', sample, ...projectArg];
  assert.equal(JSON.parse(run(...importArgs, '--dry-run')).dryRun, true);
  const first = JSON.parse(run(...importArgs));
  assert.equal(first.messagesImported, 4);
  const replay = JSON.parse(run(...importArgs));
  assert.equal(replay.messagesImported, 0);
  assert.equal(replay.messagesUnchanged, 4);
  assert.equal(replay.conflicts, 0);
  const normal = run('search', 'audio', ...projectArg);
  assert.doesNotMatch(normal, /Record a short introduction/);
  assert.match(run('search', 'audio', '--include-alternates', ...projectArg), /Record a short introduction/);
  console.log('Imported 4 messages. Replayed 4 unchanged. The audio-guide alternative is searchable on request.');
  run('memory', 'save', ...projectArg, '--kind', 'handoff', '--title', 'Next print run', '--content', 'Check the transfer on the two-color pocket map.');
  const brief = run('brief', ...projectArg);
  assert.match(brief, /Next print run/);
  console.log('\n' + brief);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
