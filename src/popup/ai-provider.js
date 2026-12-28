/** AI provider settings and the schedule notes they feed. */

import { $, h } from '../ui/dom.js';
import { AIInsights } from '../utils/ai-insights.js';
import { LLMClient } from '../utils/llm-client.js';
import { StorageManager } from '../utils/storage.js';
import { confirmOnButton, toast } from './toast.js';

/** Suggestions only: the model field accepts any name. */
const MODELS = {
  anthropic: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'],
  openai: ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4.1', 'gpt-4.1-mini'],
  google: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  custom: [],
};
const KEY_PREFIX = { openai: 'sk-', anthropic: 'sk-ant-', google: 'AIza' };

export class AIProvider {
  constructor() {
    $('aiProvider').addEventListener('change', () => this.showProvider(true));
    $('aiModel').addEventListener('input', () => this.showTemperature());
    $('aiTemperature').addEventListener('input', e => {
      $('temperatureValue').textContent = e.target.value;
    });
    $('aiForm').addEventListener('submit', e => {
      e.preventDefault();
      this.save();
    });
    confirmOnButton($('aiRemoveKeyBtn'), 'Remove this key?', async () => {
      await AIInsights.removeApiKey();
      await this.setInsights(false);
      await this.render();
    });
    $('aiInsightsToggle').addEventListener('change', e => this.setInsights(e.target.checked));
    $('refreshInsightsBtn').addEventListener('click', async () => {
      await chrome.storage.local.remove('aiInsightsCache');
      await this.renderNotes(this.events);
    });
  }

  showProvider(resetModel) {
    const provider = $('aiProvider').value;
    $('aiModels').replaceChildren(...MODELS[provider].map(value => h('option', { value })));
    if (resetModel) $('aiModel').value = MODELS[provider][0] || '';
    $('aiEndpointWrap').classList.toggle('hidden', provider !== 'custom');
    $('aiApiKey').placeholder = KEY_PREFIX[provider] ? `${KEY_PREFIX[provider]}...` : '';
    this.showTemperature();
  }

  /** Hidden where the model ignores or rejects it. */
  showTemperature() {
    const fixed =
      $('aiProvider').value === 'anthropic' || LLMClient.isReasoningModel($('aiModel').value);
    $('temperatureGroup').classList.toggle('hidden', fixed);
  }

  async render() {
    const config = await AIInsights.getConfig();
    const settings = await StorageManager.getSettings();
    $('aiProvider').value = config?.provider || 'anthropic';
    this.showProvider(!config);
    if (config) {
      $('aiModel').value = config.model || '';
      $('aiTemperature').value = config.temperature ?? 0.7;
      $('temperatureValue').textContent = String(config.temperature ?? 0.7);
      $('aiCustomEndpoint').value = config.customEndpoint || '';
      this.showTemperature();
    }
    $('aiApiKey').value = '';
    $('aiStatus').textContent = config
      ? `Saved: ${config.model}. Leave the key empty to keep the current one.`
      : 'No provider saved.';
    $('aiRemoveKeyBtn').classList.toggle('hidden', !config);
    $('aiInsightsToggle').checked = !!config && settings.aiInsightsEnabled;
    $('aiInsightsToggle').disabled = !config;
  }

  async save() {
    const previous = await AIInsights.getConfig();
    const provider = $('aiProvider').value;
    const typedKey = $('aiApiKey').value.trim();
    const config = {
      provider,
      model: $('aiModel').value.trim(),
      apiKey: typedKey || (previous?.provider === provider ? previous.apiKey : ''),
      temperature: parseFloat($('aiTemperature').value),
      customEndpoint: provider === 'custom' ? $('aiCustomEndpoint').value.trim() : undefined,
    };

    const problem = this.problemWith(config, typedKey);
    if (problem) {
      $('aiStatus').textContent = problem;
      return;
    }

    const origin = LLMClient.permissionOrigin(config);
    if (origin && !(await chrome.permissions.request({ origins: [origin] }))) {
      $('aiStatus').textContent =
        `Chrome needs your permission before PingMeet can reach ${origin}`;
      return;
    }

    await AIInsights.saveConfig(config);
    if (!previous) await this.setInsights(true);
    await this.render();
    toast('Provider saved.');
  }

  problemWith({ provider, model, apiKey, customEndpoint }, typedKey) {
    if (!model) return 'Enter a model name.';
    if (provider === 'custom') {
      const url = URL.canParse(customEndpoint) ? new URL(customEndpoint) : null;
      const local = ['localhost', '127.0.0.1'].includes(url?.hostname);
      if (!url || (url.protocol !== 'https:' && !local)) {
        return 'Enter the full endpoint address. It must use https unless it runs on this computer.';
      }
    }
    if (!apiKey) return 'Enter an API key. If your local server needs none, type any word.';
    const prefix = KEY_PREFIX[provider];
    if (typedKey && prefix && !typedKey.startsWith(prefix)) {
      return `That doesn't look like this provider's key. They start with ${prefix}`;
    }
    return null;
  }

  async setInsights(aiInsightsEnabled) {
    const settings = await StorageManager.getSettings();
    await StorageManager.saveSettings({ ...settings, aiInsightsEnabled });
  }

  /** Works without a key too, from simple rules. */
  async renderNotes(events) {
    this.events = events;
    let notes = null;
    let error = null;
    if (await AIInsights.isConfigured()) {
      const result = await AIInsights.generateInsights(events);
      if (result.success) notes = result.insights;
      else error = result.error;
    }
    notes ??= AIInsights.generateLocalInsights(events);

    $('insightsCard').classList.toggle('hidden', !notes.length && !error);
    $('insightsList').replaceChildren(
      ...notes.map(note => h('li', {}, note.text)),
      ...(error ? [h('li', { class: 'error-text' }, `Your AI provider said: ${error}`)] : [])
    );
  }
}
