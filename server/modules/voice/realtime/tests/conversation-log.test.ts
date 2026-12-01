import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import {
  createConversationLogService,
  parseConversationInput,
} from '@/modules/voice/realtime/conversation-log.service.js';

let projectPath = '';
const service = () => createConversationLogService({
  resolveProjectPath: (projectId) => (projectId === 'p1' ? projectPath : null),
});
const logDirectory = () => path.join(projectPath, '.conversation');

// 2026-12-01 15:04:05 local time, so file names do not depend on the test machine's zone.
const START = new Date(2026, 11, 1, 15, 4, 5).getTime();
const conversation = (texts: string[] = ['你好', '你好，有什么可以帮你？']) => parseConversationInput({
  startedAt: START,
  endedAt: START + 60_000,
  endReason: 'manual',
  messages: texts.map((text, index) => ({ role: index % 2 ? 'assistant' : 'user', text, at: START + index * 1000 })),
})!;

beforeEach(async () => {
  projectPath = await mkdtemp(path.join(tmpdir(), 'conversation-log-'));
});

afterEach(async () => {
  await rm(projectPath, { recursive: true, force: true });
});

test('creates .conversation and numbers logs per date and hour', async () => {
  const logs = service();
  assert.deepEqual(await logs.save('p1', conversation()), { ok: true, value: { fileName: '2026-12-01_15-1.log' } });
  assert.deepEqual(await logs.save('p1', conversation()), { ok: true, value: { fileName: '2026-12-01_15-2.log' } });

  const content = await readFile(path.join(logDirectory(), '2026-12-01_15-1.log'), 'utf8');
  assert.equal(content, [
    '开始: 2026-12-01 15:04:05',
    '结束: 2026-12-01 15:05:05',
    '结束原因: manual',
    '---',
    '[15:04:05] 我: 你好',
    '[15:04:06] 豆包: 你好，有什么可以帮你？',
    '',
  ].join('\n'));
});

test('a conversation without messages writes nothing', async () => {
  assert.deepEqual(await service().save('p1', conversation([])), { ok: true, value: null });
  await assert.rejects(readdir(logDirectory()), { code: 'ENOENT' });
});

test('lists the three newest logs oldest first, sorting the counter numerically', async () => {
  const logs = service();
  for (let index = 0; index < 10; index += 1) await logs.save('p1', conversation([`第${index + 1}次`]));
  await writeFile(path.join(logDirectory(), 'notes.txt'), 'ignored');

  const result = await logs.listRecent('p1', 3);
  assert.ok(result.ok);
  assert.deepEqual(result.value.map((record) => record.fileName), [
    '2026-12-01_15-8.log',
    '2026-12-01_15-9.log',
    '2026-12-01_15-10.log',
  ]);
  assert.deepEqual(result.value[2], {
    fileName: '2026-12-01_15-10.log',
    startedAt: '2026-12-01 15:04:05',
    endedAt: '2026-12-01 15:05:05',
    endReason: 'manual',
    messages: [{ time: '15:04:05', role: 'user', text: '第10次' }],
  });
});

test('a project without a .conversation folder has no history', async () => {
  assert.deepEqual(await service().listRecent('p1', 3), { ok: true, value: [] });
});

test('an unknown project is rejected', async () => {
  assert.equal((await service().listRecent('missing', 3)).ok, false);
  assert.equal((await service().save('missing', conversation())).ok, false);
});

test('input parsing keeps one line per message and rejects malformed bodies', () => {
  assert.equal(parseConversationInput({ startedAt: 'x', endedAt: START, messages: [] }), null);
  const parsed = parseConversationInput({
    startedAt: START,
    endedAt: START,
    endReason: 'bogus',
    messages: [
      { role: 'user', text: '第一行\n第二行', at: START },
      { role: 'system', text: 'dropped', at: START },
      { role: 'assistant', text: '   ', at: START },
    ],
  });
  assert.equal(parsed?.endReason, 'manual');
  assert.deepEqual(parsed?.messages, [{ role: 'user', text: '第一行 第二行', at: START }]);
});
