// Renders the primary transcript delta the advisor reviews: user input, reasoning, text, tool calls and results.

type Message = Record<string, any>;

const RESULT_LIMIT = 4000;

/** Synthetic messages this plugin injects carry this metadata key, so the advisor never reviews its own advice. */
export const ADVISOR_METADATA_KEY = 'opencode-advisor';

const clip = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit / 2)}\n…[elided ${text.length - limit} chars]…\n${text.slice(-limit / 2)}`;

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : part?.type ? `[${part.type}]` : ''))
    .filter(Boolean)
    .join('\n');
}

export function isAdvisorMessage(message: Message): boolean {
  return message?.type === 'synthetic' && message.metadata?.[ADVISOR_METADATA_KEY] === true;
}

export function renderMessage(message: Message, includeReasoning: boolean): string | undefined {
  if (isAdvisorMessage(message)) return undefined;
  switch (message.type) {
    case 'user':
      return `## User\n${message.text}`;
    case 'synthetic':
      return `## System note${message.description ? ` (${message.description})` : ''}\n${clip(String(message.text ?? ''), RESULT_LIMIT)}`;
    case 'assistant': {
      const lines: string[] = [`## Agent${message.agent ? ` (${message.agent})` : ''}`];
      for (const part of message.content ?? []) {
        if (part.type === 'reasoning') {
          if (includeReasoning && part.text?.trim()) lines.push(`_thinking:_ ${part.text.trim()}`);
        } else if (part.type === 'text') {
          if (part.text?.trim()) lines.push(part.text.trim());
        } else if (part.type === 'tool') {
          const state = part.state ?? {};
          lines.push(`### Tool call \`${part.name}\` (${state.status ?? 'unknown'})`);
          lines.push(`Ask input:\n${clip(JSON.stringify(state.input ?? {}, null, 2), RESULT_LIMIT)}`);
          if (state.status === 'completed' || state.status === 'error') {
            const body = contentText(state.content) || (state.error ? JSON.stringify(state.error) : '');
            lines.push(`Tool result${state.status === 'error' ? ' (error)' : ''}:\n${clip(body, RESULT_LIMIT)}`);
          }
        }
      }
      if (message.error) lines.push(`Agent error: ${JSON.stringify(message.error)}`);
      return lines.join('\n\n');
    }
    case 'shell':
      return `## Shell\n${JSON.stringify(message).slice(0, 500)}`;
    default:
      return message.type ? `## [${message.type}]` : undefined;
  }
}

export function renderDelta(messages: Message[], includeReasoning: boolean, inProgress: boolean): string {
  const body = messages
    .map((message) => renderMessage(message, includeReasoning))
    .filter((text): text is string => text !== undefined)
    .join('\n\n');
  const heading = inProgress ? '[in progress — more steps follow]' : '[turn complete]';
  return `# Session update ${heading}\n\n${body}`;
}
