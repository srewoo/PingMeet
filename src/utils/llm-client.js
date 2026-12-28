/**
 * Provider-agnostic LLM client.
 *
 * Why this exists: ai-insights.js hardcodes the same prompt three times, once
 * per provider (callOpenAIAPI / callAnthropicAPI / callGoogleAPI), with the
 * request shape and the prompt text tangled together. Adding a second AI feature
 * by copying that fork would mean six copies of a prompt to keep in sync.
 *
 * This exposes one `complete({ system, user })` call and keeps the per-provider
 * request/response differences — and only those — in one place. It reuses the
 * user's existing stored key; PingMeet never ships or proxies a key of its own.
 */

import { AI_CONFIG } from './constants.js';
import { logger } from './logger.js';

export class LLMClient {
  static ENDPOINTS = {
    openai: 'https://api.openai.com/v1/chat/completions',
    anthropic: 'https://api.anthropic.com/v1/messages',
    google: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
  };

  /** Read the user's stored provider config (key, model, provider, endpoint). */
  static async getConfig() {
    const data = await chrome.storage.local.get(AI_CONFIG.STORAGE_KEY);
    return data[AI_CONFIG.STORAGE_KEY] || null;
  }

  /**
   * Is a usable BYO key configured? Action items are LLM-only, so this gates
   * the whole feature — we say so plainly in the UI rather than silently
   * producing nothing.
   */
  static async isConfigured() {
    const config = await this.getConfig();
    return !!config?.apiKey && !!config?.provider;
  }

  /**
   * Run one completion.
   *
   * @param {Object} opts
   * @param {string} opts.system  system / instruction text
   * @param {string} opts.user    the user turn
   * @param {number} [opts.maxTokens]
   * @param {number} [opts.temperature] low by default — extraction, not prose
   * @returns {Promise<{success: boolean, text?: string, error?: string}>}
   */
  static async complete({ system, user, maxTokens = 1200, temperature = 0.2 }) {
    const config = await this.getConfig();
    if (!config?.apiKey) {
      return { success: false, error: 'No API key configured' };
    }

    try {
      let text;
      switch (config.provider) {
        case 'openai':
        case 'custom':
          text = await this.callOpenAI(config, { system, user, maxTokens, temperature });
          break;
        case 'anthropic':
          text = await this.callAnthropic(config, { system, user, maxTokens, temperature });
          break;
        case 'google':
          text = await this.callGoogle(config, { system, user, maxTokens, temperature });
          break;
        default:
          return { success: false, error: `Unsupported provider: ${config.provider}` };
      }
      return { success: true, text };
    } catch (error) {
      logger.error('LLM completion failed', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Reasoning models (o1/o3/o4, gpt-5) took the older chat-completions knobs
   * away: `max_tokens` is rejected in favour of `max_completion_tokens`, and
   * any temperature other than the default is rejected too. Users bring their
   * own model string, so match on family rather than an allow-list.
   * @param {string} model
   */
  static isReasoningModel(model) {
    return /^(o\d|gpt-5)/.test(String(model || ''));
  }

  static async callOpenAI(config, { system, user, maxTokens, temperature }) {
    const endpoint = config.customEndpoint || this.ENDPOINTS.openai;
    const reasoning = this.isReasoningModel(config.model);
    const body = {
      model: config.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    body[reasoning ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
    if (!reasoning) {
      body.temperature = temperature;
    }

    let response = await this.postOpenAI(endpoint, config.apiKey, body);

    // A custom endpoint or an unrecognised model name can still land on the
    // wrong side of that split — the API tells us exactly which parameter it
    // wants, so honour it once rather than failing the whole feature.
    if (!response.ok) {
      const message = await this.readError(response);
      if (!this.adaptUnsupportedParams(body, message)) throw new Error(message);

      logger.debug('Retrying OpenAI request with the parameters the model accepts');
      response = await this.postOpenAI(endpoint, config.apiKey, body);
      if (!response.ok) throw new Error(await this.readError(response));
    }

    const data = await response.json();
    return data.choices?.[0]?.message?.content || '';
  }

  static postOpenAI(endpoint, apiKey, body) {
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });
  }

  /**
   * Drop or rename the request parameters an OpenAI-compatible endpoint just
   * told us it doesn't support. Mutates `body`.
   *
   * Covers the two ways a thinking/reasoning model rejects a chat-completions
   * request: the renamed token limit, and a temperature it won't let us set.
   *
   * @returns {boolean} true when something changed and a retry is worthwhile
   */
  static adaptUnsupportedParams(body, errorMessage) {
    const message = String(errorMessage || '');
    let changed = false;

    const mentionsNewName = message.includes('max_completion_tokens');
    const mentionsOldName = /(?<!_)max_tokens/.test(message);

    if ('max_tokens' in body && mentionsNewName) {
      // "'max_tokens' is not supported with this model. Use 'max_completion_tokens'."
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
      changed = true;
    } else if ('max_completion_tokens' in body && (mentionsNewName || mentionsOldName)) {
      // Older or non-OpenAI-hosted endpoints only know the original name.
      body.max_tokens = body.max_completion_tokens;
      delete body.max_completion_tokens;
      changed = true;
    }

    // Thinking models accept only their default temperature — the same models
    // that renamed the limit, plus any endpoint that says so explicitly.
    if ('temperature' in body && (changed || message.includes('temperature'))) {
      delete body.temperature;
      changed = true;
    }

    return changed;
  }

  static async callAnthropic(config, { system, user, maxTokens }) {
    const response = await fetch(this.ENDPOINTS.anthropic, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
        // Without this the API refuses requests that come from a browser context.
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: maxTokens,
        // No temperature: current Claude models reject non-default values.
        // Anthropic takes the system prompt as a top-level field, not a message.
        system,
        messages: [{ role: 'user', content: user }],
      }),
    });
    if (!response.ok) throw new Error(await this.readError(response));

    const data = await response.json();
    return data.content?.find(block => block.type === 'text' || block.text)?.text || '';
  }

  static async callGoogle(config, { system, user, maxTokens, temperature }) {
    const endpoint = this.ENDPOINTS.google.replace('{model}', encodeURIComponent(config.model));
    const response = await fetch(endpoint, {
      method: 'POST',
      // Header, not ?key=: URLs end up in logs and history.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ parts: [{ text: user }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
    });
    if (!response.ok) throw new Error(await this.readError(response));

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  /**
   * Origin to request host access for, or null when the provider already allows
   * browser calls. A custom endpoint usually sends no CORS headers.
   */
  static permissionOrigin(config) {
    if (config?.provider !== 'custom') return null;
    const url = new URL(config.customEndpoint);
    return `${url.protocol}//${url.hostname}/*`;
  }

  /** Pull the most useful message out of a provider error body. */
  static async readError(response) {
    try {
      const body = await response.json();
      return body?.error?.message || body?.error || `API error ${response.status}`;
    } catch {
      return `API error ${response.status}`;
    }
  }

  /**
   * Extract a JSON value from a model response.
   *
   * Models wrap JSON in prose or ```json fences no matter how firmly you ask
   * them not to, so parse defensively: try the whole string, then the outermost
   * fenced block, then the outermost bracket pair.
   *
   * @param {string} text
   * @returns {any|null} parsed value, or null if nothing parsed
   */
  static parseJSON(text) {
    if (!text || typeof text !== 'string') return null;

    const attempts = [];
    attempts.push(text.trim());

    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) attempts.push(fence[1].trim());

    // Bracket extraction, ordered by whichever delimiter opens FIRST.
    //
    // Order matters: for `{"summary":"ok","items":[]}` a naive array-first match
    // grabs the inner `[]` and returns an empty array — losing the whole object.
    // Whichever bracket appears earliest is the outermost structure.
    const firstObj = text.indexOf('{');
    const firstArr = text.indexOf('[');
    const objMatch = text.match(/\{[\s\S]*\}/);
    const arrMatch = text.match(/\[[\s\S]*\]/);

    const objectFirst = firstObj !== -1 && (firstArr === -1 || firstObj < firstArr);
    if (objectFirst) {
      if (objMatch) attempts.push(objMatch[0]);
      if (arrMatch) attempts.push(arrMatch[0]);
    } else {
      if (arrMatch) attempts.push(arrMatch[0]);
      if (objMatch) attempts.push(objMatch[0]);
    }

    for (const candidate of attempts) {
      try {
        return JSON.parse(candidate);
      } catch {
        // try the next shape
      }
    }

    logger.warn('Could not parse JSON from model response');
    return null;
  }
}
