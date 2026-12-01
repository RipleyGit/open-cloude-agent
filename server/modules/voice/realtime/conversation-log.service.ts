import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

const CONVERSATION_DIRECTORY = '.conversation';
// `2026-12-01_15-3.log`: local date, local hour, then a per-hour counter.
const LOG_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2}_\d{2})-(\d+)\.log$/;
const MAX_MESSAGES = 2000;
const MAX_TEXT_LENGTH = 4000;
const END_REASONS = ['manual', 'error', 'closed', 'interrupted'] as const;
const ROLE_LABELS = { user: '我', assistant: '豆包' } as const;
const LABEL_ROLES: Record<string, ConversationRole> = { 我: 'user', 豆包: 'assistant' };

type ConversationRole = keyof typeof ROLE_LABELS;
type ConversationEndReason = (typeof END_REASONS)[number];

type ConversationMessage = { role: ConversationRole; text: string; at: number };

type ConversationInput = {
  startedAt: number;
  endedAt: number;
  endReason: ConversationEndReason;
  messages: ConversationMessage[];
};

type ConversationRecord = {
  fileName: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  messages: Array<{ role: ConversationRole; text: string; time: string }>;
};

type ConversationLogDependencies = {
  /** Resolves a DB project id to its folder; null for an unknown project. */
  resolveProjectPath: (projectId: string) => string | null;
  fs?: Pick<typeof fsPromises, 'mkdir' | 'readdir' | 'readFile' | 'writeFile'>;
};

type ConversationLogResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

const pad = (value: number) => String(value).padStart(2, '0');
const formatDate = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const formatTime = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
const formatDateTime = (ms: number) => `${formatDate(new Date(ms))} ${formatTime(new Date(ms))}`;

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * Validates a conversation posted by the browser. Returns null when the body
 * is malformed; drops empty bubbles and caps counts and lengths so one request
 * cannot write an unbounded file.
 */
export function parseConversationInput(value: unknown): ConversationInput | null {
  if (typeof value !== 'object' || value === null) return null;
  const body = value as Record<string, unknown>;
  if (!isTimestamp(body.startedAt) || !isTimestamp(body.endedAt) || !Array.isArray(body.messages)) return null;
  const endReason = END_REASONS.find((reason) => reason === body.endReason) ?? 'manual';
  const messages: ConversationMessage[] = [];
  for (const item of body.messages.slice(-MAX_MESSAGES)) {
    if (typeof item !== 'object' || item === null) continue;
    const { role, text, at } = item as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') continue;
    // One line per message keeps the log greppable and parseable.
    const singleLine = text.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
    if (!singleLine) continue;
    messages.push({ role, text: singleLine, at: isTimestamp(at) ? at : body.startedAt });
  }
  return { startedAt: body.startedAt, endedAt: body.endedAt, endReason, messages };
}

function renderLog(conversation: ConversationInput): string {
  const lines = [
    `开始: ${formatDateTime(conversation.startedAt)}`,
    `结束: ${formatDateTime(conversation.endedAt)}`,
    `结束原因: ${conversation.endReason}`,
    '---',
    ...conversation.messages.map((message) =>
      `[${formatTime(new Date(message.at))}] ${ROLE_LABELS[message.role]}: ${message.text}`),
  ];
  return `${lines.join('\n')}\n`;
}

function parseLog(fileName: string, content: string): ConversationRecord {
  const record: ConversationRecord = { fileName, startedAt: '', endedAt: '', endReason: '', messages: [] };
  for (const line of content.split('\n')) {
    const message = /^\[(\d{2}:\d{2}:\d{2})\] (我|豆包): (.*)$/.exec(line);
    if (message) {
      record.messages.push({ time: message[1], role: LABEL_ROLES[message[2]], text: message[3] });
      continue;
    }
    const header = /^(开始|结束|结束原因): (.*)$/.exec(line);
    if (header?.[1] === '开始') record.startedAt = header[2];
    if (header?.[1] === '结束') record.endedAt = header[2];
    if (header?.[1] === '结束原因') record.endReason = header[2];
  }
  return record;
}

/** Sort key for log names: date-hour prefix, then the numeric counter. */
function compareLogNames(left: string, right: string): number {
  const a = LOG_FILE_PATTERN.exec(left);
  const b = LOG_FILE_PATTERN.exec(right);
  if (!a || !b) return left.localeCompare(right);
  return a[1] === b[1] ? Number(a[2]) - Number(b[2]) : a[1].localeCompare(b[1]);
}

const isErrnoCode = (error: unknown, code: string) =>
  typeof error === 'object' && error !== null && (error as { code?: string }).code === code;

/**
 * Stores each finished 对话 call as `<project>/.conversation/<date>_<hour>-<n>.log`
 * and reads back the most recent ones. Consumed by the Voice router.
 */
export function createConversationLogService({ resolveProjectPath, fs = fsPromises }: ConversationLogDependencies) {
  const directoryFor = (projectId: string) => {
    const projectPath = resolveProjectPath(projectId);
    return projectPath ? path.join(projectPath, CONVERSATION_DIRECTORY) : null;
  };

  const listLogNames = async (directory: string) => {
    try {
      return (await fs.readdir(directory)).filter((name) => LOG_FILE_PATTERN.test(name)).sort(compareLogNames);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
  };

  return {
    async save(projectId: string, conversation: ConversationInput): Promise<ConversationLogResult<{ fileName: string } | null>> {
      const directory = directoryFor(projectId);
      if (!directory) return { ok: false, status: 404, error: 'Project not found' };
      // A call that never produced a subtitle is not worth a file.
      if (conversation.messages.length === 0) return { ok: true, value: null };

      await fs.mkdir(directory, { recursive: true });
      const start = new Date(conversation.startedAt);
      const prefix = `${formatDate(start)}_${pad(start.getHours())}`;
      const existing = (await listLogNames(directory))
        .map((name) => LOG_FILE_PATTERN.exec(name))
        .filter((match) => match?.[1] === prefix)
        .map((match) => Number(match?.[2]));
      let index = Math.max(0, ...existing) + 1;
      const content = renderLog(conversation);
      // `wx` refuses to overwrite, so two calls ending together take different indexes.
      for (;;) {
        const fileName = `${prefix}-${index}.log`;
        try {
          await fs.writeFile(path.join(directory, fileName), content, { encoding: 'utf8', flag: 'wx' });
          return { ok: true, value: { fileName } };
        } catch (error) {
          if (!isErrnoCode(error, 'EEXIST')) throw error;
          index += 1;
        }
      }
    },

    async listRecent(projectId: string, limit: number): Promise<ConversationLogResult<ConversationRecord[]>> {
      const directory = directoryFor(projectId);
      if (!directory) return { ok: false, status: 404, error: 'Project not found' };
      const names = (await listLogNames(directory)).slice(-limit);
      const records = await Promise.all(names.map(async (name) =>
        parseLog(name, await fs.readFile(path.join(directory, name), 'utf8'))));
      return { ok: true, value: records };
    },
  };
}
