import type { Attachment, TokenUsage } from '../schema.js';
import { checkTypes, defined, isNum, isObj, num, obj, str, unknownKeys, type Obj } from '../util.js';

/**
 * Gemini API content, shared by the Gemini CLI and Qwen Code adapters. Both
 * store the model's `PartListUnion` / `Content` as sent to the API (the
 * `@google/genai` Part type): a string, one Part, or an array of strings and
 * Parts. Qwen Code is a Gemini CLI fork and kept that content type.
 */

/** Keys of a `@google/genai` Part. A new key is drift (a new kind of content). */
export const PART_FIELDS: ReadonlySet<string> = new Set([
  'text', 'thought', 'thoughtSignature', 'functionCall', 'functionResponse', 'inlineData', 'fileData',
  'executableCode', 'codeExecutionResult', 'videoMetadata', 'partMetadata', 'mediaResolution', 'toolCall', 'toolResponse',
]);

/** Keys of `GenerateContentResponseUsageMetadata` (Qwen Code stores it raw). */
export const USAGE_METADATA_FIELDS: ReadonlySet<string> = new Set([
  'promptTokenCount', 'candidatesTokenCount', 'cachedContentTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount',
  'totalTokenCount', 'trafficType', 'promptTokensDetails', 'candidatesTokensDetails', 'cacheTokensDetails', 'toolUsePromptTokensDetails',
]);
export const USAGE_METADATA_COUNTS = ['promptTokenCount', 'candidatesTokenCount', 'cachedContentTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount', 'totalTokenCount'] as const;

export interface FunctionCallPart {
  id: string | undefined;
  name: string;
  args: unknown;
}

export interface FunctionResponsePart {
  id: string | undefined;
  name: string | undefined;
  output: string;
  isError: boolean;
  response: unknown;
}

export interface Parts {
  /** Text parts that are not thoughts. */
  texts: string[];
  /** Text parts flagged `thought: true` (Gemini thought summaries kept in content). */
  thoughts: string[];
  calls: FunctionCallPart[];
  responses: FunctionResponsePart[];
  attachments: Attachment[];
  /** `part:<key>` for every Part key not in PART_FIELDS. */
  unknownParts: string[];
}

/**
 * Text of a function response. Gemini CLI wraps tool output as
 * `{output: "..."}` or `{error: "..."}`; anything else is kept as JSON so
 * nothing is lost.
 */
function responseText(response: unknown): { output: string; isError: boolean } {
  const r = obj(response);
  if (!r) return { output: typeof response === 'string' ? response : response === undefined ? '' : JSON.stringify(response), isError: false };
  const error = r.error;
  if (str(r.output) !== undefined) return { output: str(r.output)!, isError: error !== undefined && error !== null && error !== '' };
  if (str(error) !== undefined) return { output: str(error)!, isError: true };
  if (str(r.content) !== undefined) return { output: str(r.content)!, isError: false };
  return { output: JSON.stringify(r), isError: isObj(error) };
}

/** Split a PartListUnion (or a Content's `parts`) into texts, thoughts, calls, responses and attachments. */
export function geminiParts(content: unknown): Parts {
  const out: Parts = { texts: [], thoughts: [], calls: [], responses: [], attachments: [], unknownParts: [] };
  const list = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
  for (const p of list) {
    if (typeof p === 'string') {
      out.texts.push(p);
      continue;
    }
    if (!isObj(p)) continue;
    out.unknownParts.push(...unknownKeys(p, PART_FIELDS, 'part:'));
    const text = str(p.text);
    if (text !== undefined) (p.thought === true ? out.thoughts : out.texts).push(text);
    const fc = obj(p.functionCall);
    if (fc) out.calls.push({ id: str(fc.id), name: str(fc.name) ?? '', args: fc.args });
    const fr = obj(p.functionResponse);
    if (fr) out.responses.push({ id: str(fr.id), name: str(fr.name), ...responseText(fr.response), response: fr.response });
    const inline = obj(p.inlineData);
    if (inline) out.attachments.push(defined({ type: kindOf(str(inline.mimeType)), mediaType: str(inline.mimeType) }));
    const file = obj(p.fileData);
    if (file) out.attachments.push(defined({ type: kindOf(str(file.mimeType)), mediaType: str(file.mimeType), source: str(file.fileUri) }));
    if (p.executableCode !== undefined) out.texts.push(str(obj(p.executableCode)?.code) ?? '');
    if (p.codeExecutionResult !== undefined) out.texts.push(str(obj(p.codeExecutionResult)?.output) ?? '');
  }
  return out;
}

function kindOf(mime: string | undefined): Attachment['type'] {
  if (!mime) return 'other';
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf' || mime.startsWith('text/')) return 'document';
  return 'file';
}

/**
 * Normalise Gemini API token counts to the schema.
 *
 * Gemini API `UsageMetadata` (ai.google.dev generate-content reference):
 * `promptTokenCount` is the whole prompt and includes the cached part
 * (`cachedContentTokenCount`); `candidatesTokenCount` is the response
 * without thoughts; `toolUsePromptTokenCount` and `thoughtsTokenCount` are
 * counted apart, since `totalTokenCount` = prompt + tool-use prompt +
 * thoughts + candidates. tokscale (`normalize_gemini_session_input_and_cache`)
 * and codeburn read it the same way.
 *
 * So: input = prompt - cached + tool-use prompt (tool-use prompt tokens are
 * billed as input); cacheRead = cached; output = candidates + thoughts;
 * reasoning = thoughts. Gemini reports no cache writes.
 *
 * `outputIncludesThoughts` is for Qwen Code, whose OpenAI-compatible
 * backends put reasoning inside the candidates count (see qwen-code.ts).
 */
export function geminiUsage(c: { prompt: number; cached: number; candidates: number; thoughts: number; tool: number }, outputOverride?: number): TokenUsage {
  const cached = Math.min(Math.max(0, c.cached), Math.max(0, c.prompt));
  const output = outputOverride ?? Math.max(0, c.candidates) + Math.max(0, c.thoughts);
  const thoughts = Math.max(0, c.thoughts);
  return defined({
    input: Math.max(0, c.prompt) - cached + Math.max(0, c.tool),
    output,
    cacheRead: cached,
    cacheWrite: 0,
    reasoning: thoughts > 0 ? Math.min(thoughts, output) : undefined,
  });
}

/** Unknown keys and changed number types of a raw usageMetadata object. */
export function checkUsageMetadata(u: Obj, prefix: string, out: string[]): void {
  out.push(...unknownKeys(u, USAGE_METADATA_FIELDS, prefix));
  checkTypes(u, USAGE_METADATA_COUNTS, isNum, prefix, out);
}

export const n0 = (v: unknown): number => num(v) ?? 0;
