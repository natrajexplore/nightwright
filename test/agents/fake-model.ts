/**
 * A scripted Omega model provider: it answers with the given texts in turn
 * and keeps every request, so a test sees exactly what the agent was sent.
 */
import { ProviderRegistry, type ModelProvider, type ModelRequest, type ModelResponse } from '@future-agi/omega-core';

export const FAKE_MODEL = 'fake:judge';

export interface ScriptedModel {
  provider: ModelProvider;
  providers: ProviderRegistry;
  requests: ModelRequest[];
  /** The text of each request's messages, by role. */
  sent: () => { role: string; text: string }[][];
}

/** Each answer is a text, or an Error the provider throws. The last one repeats. */
export function scriptedModel(answers: readonly (string | Error)[], id: string = FAKE_MODEL): ScriptedModel {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id,
    supports: ['text'],
    generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve({ content: answer ?? '' });
    },
  };
  const sent = () =>
    requests.map((request) => request.messages.map((message) => ({ role: message.role, text: typeof message.content === 'string' ? message.content : JSON.stringify(message.content) })));
  return { provider, providers: new ProviderRegistry().register(provider), requests, sent };
}
