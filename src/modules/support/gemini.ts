import type Anthropic from '@anthropic-ai/sdk';
import type { SupportClient } from './agent.ts';

const URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type Reply = { role: 'assistant'; content?: string | null; tool_calls?: ToolCall[] };

/**
 * Gemini behind the same interface as the Anthropic client, so that the tool loop, the
 * deadline and the check of the answer are the same for both.
 */
export function geminiClient(apiKey: string): SupportClient {
  // Gemini signs its tool calls and wants them back unchanged, so the original reply is kept.
  const originals = new WeakMap<object, Reply>();

  const toMessages = (message: Anthropic.MessageParam): object[] => {
    if (typeof message.content === 'string') return [{ role: message.role, content: message.content }];
    const original = originals.get(message.content);
    if (original) return [original];
    return message.content.flatMap((block) =>
      block.type === 'tool_result' ? [{ role: 'tool', tool_call_id: block.tool_use_id, content: block.content }] : [],
    );
  };

  return {
    messages: {
      async create(params, options) {
        const res = await fetch(URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: params.model,
            max_tokens: params.max_tokens,
            reasoning_effort: 'low',
            messages: [{ role: 'system', content: params.system }, ...params.messages.flatMap(toMessages)],
            tools: (params.tools as Anthropic.Tool[]).map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: { type: 'object', properties: {} } },
            })),
          }),
          signal: options?.signal,
        });
        if (!res.ok) throw new Error(`Gemini answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const body = (await res.json()) as { choices?: { message?: Reply; finish_reason?: string }[] };
        const choice = body.choices?.[0];
        if (!choice?.message) throw new Error('Gemini sent no answer');

        const calls = choice.message.tool_calls ?? [];
        const content = calls.length
          ? calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.function.name, input: {} }))
          : [{ type: 'text', text: choice.message.content ?? '' }];
        originals.set(content, choice.message);
        const stop_reason = calls.length ? 'tool_use' : choice.finish_reason === 'stop' ? 'end_turn' : 'max_tokens';
        return { stop_reason, content } as Anthropic.Message;
      },
    },
  };
}
