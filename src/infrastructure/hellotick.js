/**
 * HelloTick WhatsApp API client: free-form text (bot replies) and approved templates.
 * Docs: the HelloTick panel. Auth: `Authorization: Bearer HELLOTICK_API_KEY`.
 */
import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';

const TIMEOUT_MS = 10_000;

export class HelloTickError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HelloTickError';
    this.status = status;
  }
}

async function call(path, body) {
  const { apiKey, baseUrl } = config.hellotick;
  if (!apiKey) throw new AppError('HELLOTICK_API_KEY is not set', 500, 'CONFIG_ERROR');

  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new HelloTickError(
      `HelloTick ${path} failed with ${response.status}: ${text.slice(0, 200)}`,
      response.status,
    );
  }
  return text ? JSON.parse(text) : null;
}

export const hellotick = {
  /**
   * Free-form text. WhatsApp only delivers it within 24 hours of the recipient's last
   * message to us (fine for bot replies); notifications outside that window need a template.
   * @param {{ phone: string, message: string }} payload phone as "+91XXXXXXXXXX"
   */
  sendText: (payload) => call('/api/send', payload),

  /**
   * Sends an approved WhatsApp template message.
   * @param {{ phone: string, template: { name: string, language: { code: string }, components?: object[] } }} payload
   */
  sendTemplate: (payload) => call('/api/send/template', payload),
};
