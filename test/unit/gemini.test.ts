import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { geminiClient } from '../../src/modules/support/gemini.ts';

afterEach(() => vi.unstubAllGlobals());

const reply = (message: object, finish_reason = 'stop') => Response.json({ choices: [{ message, finish_reason }] });
const params = (messages: Anthropic.MessageParam[]): Anthropic.MessageCreateParamsNonStreaming => ({
  model: 'gemini-test',
  max_tokens: 100,
  system: 'rules',
  tools: [{ name: 'get_order_status', description: 'd', input_schema: { type: 'object' } }],
  messages,
});

it('runs a tool round and returns the signed call unchanged', async () => {
  const call = {
    role: 'assistant',
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'get_order_status', arguments: '{}' }, extra_content: { google: { thought_signature: 'sig' } } },
    ],
  };
  const fetch = vi.fn().mockResolvedValueOnce(reply(call, 'tool_calls')).mockResolvedValueOnce(reply({ role: 'assistant', content: 'Done' }));
  vi.stubGlobal('fetch', fetch);
  const client = geminiClient('key');

  const first = await client.messages.create(params([{ role: 'user', content: 'where?' }]));
  expect(first).toMatchObject({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c1', name: 'get_order_status' }] });

  const second = await client.messages.create(
    params([
      { role: 'user', content: 'where?' },
      { role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"status":"READY"}' }] },
    ]),
  );
  expect(second).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] });
  expect(JSON.parse(fetch.mock.calls[1]![1].body).messages).toEqual([
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'where?' },
    call,
    { role: 'tool', tool_call_id: 'c1', content: '{"status":"READY"}' },
  ]);
});

it('fails on an error status and marks a cut-off answer', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('quota', { status: 429 })).mockResolvedValueOnce(reply({ content: 'Your' }, 'length')));
  const client = geminiClient('key');
  const ask = () => client.messages.create(params([{ role: 'user', content: 'where?' }]));
  await expect(ask()).rejects.toThrow('429');
  expect((await ask()).stop_reason).toBe('max_tokens');
});
