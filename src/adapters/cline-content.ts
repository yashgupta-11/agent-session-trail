/**
 * Content blocks of Cline messages, shared by both formats. The legacy
 * format stores Anthropic `MessageParam` blocks (image `source`,
 * `document`); the SDK stores its own provider-neutral blocks (image
 * `data`/`mediaType`, `file`, `media`). Both use `text`, `thinking`,
 * `redacted_thinking`, `tool_use` and `tool_result` with Anthropic field
 * names, so one mapper serves both with a per-format catalogue.
 */
import type { Attachment, Role, SessionEvent } from '../schema.js';
import { arr, bool, checkTypes, defined, isObj, isStr, obj, str, unknownKeys, type Obj } from '../util.js';
import { LEGACY_RESUME_WARNING } from './cline-catalog.js';

export type Base = { line: number; timestamp?: string; recordId?: string };

export interface MessageInput {
  role: Role;
  content: unknown;
  base: Base;
  /** Known fields per block type for this format. */
  blocks: Record<string, ReadonlySet<string>>;
  /** Tool names by call id, filled by calls and read by results, so results carry the name of an earlier call. */
  toolNames: Map<string, string>;
  /** Whether the user-role text parts were written by Cline rather than typed. */
  injected: (texts: string[]) => boolean;
  model?: string;
  messageId?: string;
  compactSummary?: boolean;
}

/**
 * Turn one stored message into events: a user message (its text and
 * attachments) followed by its tool results; an assistant message as one
 * event per block in order (text, reasoning, tool call). Unknown block types
 * become unknown events with the raw block and are named in `unknownFields`.
 */
export function mapMessage(m: MessageInput): { events: SessionEvent[]; unknownFields: string[] } {
  const events: SessionEvent[] = [];
  const unknownFields: string[] = [];
  const withId = defined({ messageId: m.messageId });
  const blocks: unknown[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (arr(m.content) ?? []);

  if (m.role !== 'assistant') {
    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const results: SessionEvent[] = [];
    for (const b of blocks) {
      const block = obj(b);
      const bt = str(block?.type) ?? '<missing>';
      const known = blockFields(m.blocks, bt);
      if (!block || !known) {
        unknownFields.push('block:' + bt);
        results.push({ kind: 'unknown', ...m.base, reason: 'unknown_content_type', type: `${m.role}/${bt}`, raw: b });
        continue;
      }
      unknownFields.push(...unknownKeys(block, known, `block:${bt}.`));
      if (bt === 'text') {
        checkTypes(block, ['text'], isStr, 'block:text.', unknownFields);
        texts.push(str(block.text) ?? '');
      } else if (bt === 'tool_result') {
        results.push(toolResult(block, m.base, m.toolNames));
      } else if (bt === 'thinking' || bt === 'redacted_thinking') {
        results.push(reasoning(block, m.base, withId));
      } else if (bt === 'tool_use') {
        results.push(toolCall(block, m.base, withId, m.toolNames));
      } else {
        attachments.push(attachmentOf(block));
      }
    }
    if (texts.length || attachments.length) {
      const injected = m.injected(texts) || m.compactSummary === true;
      events.push(defined({
        kind: 'message' as const,
        ...m.base,
        ...withId,
        role: m.role,
        text: texts.join('\n'),
        injected: injected || undefined,
        compactSummary: m.compactSummary || undefined,
        attachments: attachments.length ? attachments : undefined,
      }));
    }
    events.push(...results);
    return { events, unknownFields };
  }

  for (const b of blocks) {
    const block = obj(b);
    const bt = str(block?.type) ?? '<missing>';
    const known = blockFields(m.blocks, bt);
    if (!block || !known) {
      unknownFields.push('block:' + bt);
      events.push({ kind: 'unknown', ...m.base, reason: 'unknown_content_type', type: 'assistant/' + bt, raw: b });
      continue;
    }
    unknownFields.push(...unknownKeys(block, known, `block:${bt}.`));
    switch (bt) {
      case 'text':
        checkTypes(block, ['text'], isStr, 'block:text.', unknownFields);
        events.push(defined({ kind: 'message' as const, ...m.base, ...withId, role: 'assistant' as const, text: str(block.text) ?? '', model: m.model, compactSummary: m.compactSummary || undefined }));
        break;
      case 'thinking':
      case 'redacted_thinking':
        events.push(reasoning(block, m.base, withId));
        break;
      case 'tool_use':
        events.push(toolCall(block, m.base, withId, m.toolNames));
        break;
      case 'tool_result':
        events.push(toolResult(block, m.base, m.toolNames));
        break;
      default:
        events.push(defined({ kind: 'message' as const, ...m.base, ...withId, role: 'assistant' as const, text: '', model: m.model, attachments: [attachmentOf(block)] }));
    }
  }
  return { events, unknownFields };
}

/**
 * The field set for a block type. Own keys only: a block typed "constructor"
 * or "toString" must read as unknown, not as Object.prototype's member.
 */
function blockFields(blocks: Record<string, ReadonlySet<string>>, type: string): ReadonlySet<string> | undefined {
  return Object.hasOwn(blocks, type) ? blocks[type] : undefined;
}

function reasoning(block: Obj, base: Base, withId: { messageId?: string }): SessionEvent {
  if (block.type === 'redacted_thinking') return { kind: 'reasoning', ...base, ...withId, text: '', encrypted: true };
  const text = str(block.thinking) ?? '';
  return defined({ kind: 'reasoning' as const, ...base, ...withId, text, encrypted: (!text && !!str(block.signature)) || undefined });
}

function toolCall(block: Obj, base: Base, withId: { messageId?: string }, names: Map<string, string>): SessionEvent {
  const callId = str(block.id) ?? '';
  const name = str(block.name) ?? '';
  names.set(callId, name);
  // The classic extension reaches MCP servers through these two tools; other names are its own tools.
  const toolType = name === 'use_mcp_tool' || name === 'access_mcp_resource' ? 'mcp' : 'function';
  return { kind: 'tool_call', ...base, ...withId, callId, name, input: block.input, toolType };
}

function toolResult(block: Obj, base: Base, names: Map<string, string>): SessionEvent {
  const callId = str(block.tool_use_id) ?? '';
  const known = names.get(callId);
  const { text, attachments } = flatten(block.content);
  return defined({
    kind: 'tool_result' as const,
    ...base,
    callId,
    // The SDK stores the tool name on the result too; use it when the call was not seen.
    name: known ?? str(block.name),
    output: text,
    isError: bool(block.is_error),
    attachments: attachments.length ? attachments : undefined,
    orphan: known === undefined || undefined,
  });
}

/** An image, document, file or generated-media block as an attachment, without inline data. */
export function attachmentOf(block: Obj): Attachment {
  const t = str(block.type);
  if (t === 'file') return defined({ type: 'file' as const, source: str(block.path) });
  if (t === 'media') {
    const media = obj(block.media);
    return defined({ type: 'other' as const, mediaType: str(media?.mimeType) ?? str(media?.mediaType), source: str(media?.path) ?? str(media?.url) });
  }
  const source = obj(block.source);
  return defined({
    type: (t === 'document' ? 'document' : 'image') as Attachment['type'],
    // Legacy keeps the Anthropic `source`; the SDK puts `mediaType` on the block.
    mediaType: str(source?.media_type) ?? str(block.mediaType),
    source: str(source?.url) ?? str(source?.file_id) ?? (str(source?.type) === 'base64' ? undefined : str(source?.path)),
  });
}

/** Text of a string or a list of text, image and file parts; non-text parts become attachments. */
export function flatten(content: unknown): { text: string; attachments: Attachment[] } {
  if (typeof content === 'string') return { text: content, attachments: [] };
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const b of arr(content) ?? []) {
    if (typeof b === 'string') texts.push(b);
    else if (isObj(b)) {
      const t = str(b.type);
      if (t === 'text') texts.push(str(b.text) ?? '');
      else if (t === 'image' || t === 'document' || t === 'file' || t === 'media') attachments.push(attachmentOf(b));
      else if (str(b.text) !== undefined) texts.push(str(b.text)!);
    }
  }
  return { text: texts.join('\n'), attachments };
}

/**
 * Text Cline writes into user-role messages itself: environment details,
 * tool results the classic extension sent as text ("[read_file for 'x']
 * Result:"), resumption and error notices, and the SDK's legacy-resume
 * warning. A user message counts as injected when every text part is one of
 * these; a part a person typed (`<task>`, `<feedback>`, `<answer>`, an SDK
 * `<user_input>`) keeps the message typed.
 */
const CLINE_WRITTEN = /^\s*(<environment_details>|\[TASK RESUMPTION\]|<explicit_instructions\b|\[ERROR\]|\[Response interrupted|# task_progress|<task_progress>|\[[^\]\n]{1,300}\] Result:)/;

export function writtenByCline(texts: string[]): boolean {
  return texts.length > 0 && texts.every((t) => CLINE_WRITTEN.test(t) || t.trim() === LEGACY_RESUME_WARNING);
}
