import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { classifyThreadSource, createLocalThreadMetadataReader, readLocalThreadMetadata } from './localThreadMetadata.js';

test('prefers the generated chat name and keeps the raw prompt as a preview', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dashboard-title-'));
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  const database = new DatabaseSync(path.join(directory, 'state_5.sqlite'));
  database.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO projects (id, name) VALUES ('project-1', 'School Dashboard');
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      name TEXT,
      preview TEXT,
      source TEXT,
      thread_source TEXT,
      model TEXT,
      reasoning_effort TEXT,
      git_branch TEXT,
      cwd TEXT,
      archived INTEGER,
      project_id TEXT,
      updated_at_ms INTEGER
    );
    INSERT INTO threads VALUES (
      'thread-1', '# Files mentioned by the user: clipboard.png', 'Fix mobile UX and auth flows',
      'make these changes to the UI/UX', 'vscode', 'user', 'gpt-5.6-sol', 'high', 'main',
      'C:/repo', 0, 'project-1', 1784600000000
    );
    INSERT INTO threads VALUES (
      'thread-2', 'You are operating inside one temporary assignment workspace.', NULL,
      'You are operating inside one temporary assignment workspace.', 'exec', 'school-dashboard',
      'gpt-5.6-luna', 'medium', NULL, 'C:/tmp/workspace', 0, NULL, 1784600001000
    );
  `);
  database.close();

  try {
    const rows = readLocalThreadMetadata().sort((a, b) => a.threadId.localeCompare(b.threadId));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].displayName, 'Fix mobile UX and auth flows');
    assert.equal(rows[0].preview, 'make these changes to the UI/UX');
    assert.equal(rows[0].source, 'desktop');
    assert.equal(rows[0].sourceLabel, null);
    assert.equal(rows[0].projectName, 'School Dashboard');
    assert.equal(rows[0].reasoningEffort, 'high');
    assert.equal(rows[0].gitBranch, 'main');
    assert.equal(rows[0].updatedAt, 1784600000);

    assert.equal(rows[1].displayName, null);
    assert.equal(rows[1].source, 'exec');
    assert.equal(rows[1].sourceLabel, 'school-dashboard');
    assert.equal(rows[1].preview, 'You are operating inside one temporary assignment workspace.');
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('classifies guardian reviews, subagents, and voice threads', () => {
  assert.equal(classifyThreadSource('{"subagent":{"other":"guardian"}}', 'guardian_review').source, 'review');
  assert.equal(classifyThreadSource('{"subagent":{"thread_spawn":{}}}', 'subagent').source, 'subagent');
  assert.equal(classifyThreadSource('vscode', 'realtime_voice').source, 'voice');
  assert.equal(classifyThreadSource('cli', null).source, 'cli');
  assert.deepEqual(classifyThreadSource('vscode', null), { source: 'desktop', sourceLabel: null });
});


test('provider reader reuses unchanged metadata and sees commits, rollback and replacement', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-metadata-cache-'));
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  const statePath = path.join(directory, 'state_5.sqlite');
  let writer = new DatabaseSync(statePath);
  const reader = createLocalThreadMetadataReader();
  const schema = `CREATE TABLE threads (
    id TEXT PRIMARY KEY, name TEXT, preview TEXT, first_user_message TEXT,
    title TEXT, updated_at_ms INTEGER
  )`;
  try {
    writer.exec(schema);
    writer.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)')
      .run('one', 'Original', 'Short preview', 'unused prompt '.repeat(100_000), 'unused title', 1000);
    const first = reader.read();
    assert.equal(first[0].preview, 'Short preview');
    assert.strictEqual(reader.read(), first, 'unchanged source reuses the retained result');

    // Codex rename does not necessarily change updated_at. Timestamp-only
    // invalidation would silently retain the old name.
    writer.exec("UPDATE threads SET name = 'Renamed' WHERE id = 'one'");
    const renamed = reader.read();
    assert.notStrictEqual(renamed, first);
    assert.equal(renamed[0].displayName, 'Renamed');
    assert.equal(renamed[0].updatedAt, first[0].updatedAt);
    assert.strictEqual(reader.read(), renamed);

    writer.exec("INSERT INTO threads VALUES ('two', NULL, '  \t ', 'fallback prompt', 'fallback title', 1000)");
    const appended = reader.read();
    assert.equal(appended.length, 2);
    assert.equal(appended.find((row) => row.threadId === 'two')?.preview, 'fallback prompt');
    writer.exec("BEGIN; UPDATE threads SET name = 'Not committed'; ROLLBACK;");
    assert.strictEqual(reader.read(), appended, 'rolled back changes do not invalidate the cache');

    writer.close();
    fs.renameSync(statePath, `${statePath}.old`);
    writer = new DatabaseSync(statePath);
    writer.exec(schema);
    writer.exec("INSERT INTO threads VALUES ('replacement', NULL, NULL, NULL, 'title only', 2000)");
    assert.deepEqual(reader.read().map((row) => row.threadId), ['replacement']);
    assert.equal(reader.read()[0].preview, 'title only');

    writer.close();
    reader.close();
    fs.truncateSync(statePath, 0);
    writer = new DatabaseSync(statePath);
    writer.exec(schema);
    writer.exec("INSERT INTO threads VALUES ('rebuilt', NULL, 'rebuilt preview', NULL, NULL, 3000)");
    assert.deepEqual(reader.read().map((row) => row.threadId), ['rebuilt']);
  } finally {
    reader.close();
    writer.close();
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
