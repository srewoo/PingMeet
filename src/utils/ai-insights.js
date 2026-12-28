/**
 * AI Meeting Insights Service
 * Provides AI-powered analysis of meeting patterns
 * Requires user-provided API key (stored locally)
 */

import { AI_CONFIG } from './constants.js';
import { logger } from '../utils/logger.js';
import { StorageManager } from './storage.js';
import { LLMClient } from './llm-client.js';

export class AIInsights {
  /**
   * AI insights are opt-in via settings.aiInsightsEnabled, switched on when the
   * user saves a key and togglable beside it. When disabled, all AI calls short-circuit and the popup
   * falls back to local heuristic insights.
   */
  static async isEnabled() {
    try {
      const settings = await StorageManager.getSettings();
      return !!settings?.aiInsightsEnabled;
    } catch {
      return false;
    }
  }

  static SYSTEM_PROMPT = [
    "You are a productivity assistant analyzing meeting schedules. Provide brief, actionable insights about the user's meetings.",
    'Focus on: meeting load, potential conflicts, gaps for focus time, and patterns. Keep each insight to 1-2 sentences.',
    '',
    'Return ONLY a valid JSON array (no markdown, no code blocks):',
    '[{"type": "warning", "text": "insight text here"}]',
    'type must be one of: warning, suggestion, info',
  ].join('\n');

  /**
   * Save AI configuration to local storage
   */
  static async saveConfig(config) {
    await chrome.storage.local.set({ [AI_CONFIG.STORAGE_KEY]: config });
  }

  /**
   * Get stored configuration
   */
  static async getConfig() {
    const data = await chrome.storage.local.get(AI_CONFIG.STORAGE_KEY);
    return data[AI_CONFIG.STORAGE_KEY] || null;
  }

  /**
   * Remove AI configuration
   */
  static async removeApiKey() {
    await chrome.storage.local.remove(AI_CONFIG.STORAGE_KEY);
    await chrome.storage.local.remove(AI_CONFIG.INSIGHTS_CACHE_KEY);
  }

  /**
   * Check if AI is configured
   */
  static async isConfigured() {
    if (!(await this.isEnabled())) return false;
    const config = await this.getConfig();
    return !!config?.apiKey;
  }

  /**
   * Generate meeting insights using AI
   */
  static async generateInsights(events) {
    if (!(await this.isEnabled())) {
      return { success: false, error: 'AI insights disabled (beta feature, opt in via settings)' };
    }
    const config = await this.getConfig();
    if (!config?.apiKey) {
      return { success: false, error: 'No API key configured' };
    }

    // Check cache first
    const cached = await this.getCachedInsights();
    if (cached && !this.isCacheExpired(cached.timestamp)) {
      return { success: true, insights: cached.insights, fromCache: true };
    }

    try {
      // Prepare meeting data for AI analysis
      const meetingsSummary = this.prepareMeetingsSummary(events);

      const result = await LLMClient.complete({
        system: this.SYSTEM_PROMPT,
        user: `Analyze these meetings for today and provide insights:\n${meetingsSummary}`,
        // Reasoning models spend this budget on thinking before they answer.
        maxTokens: LLMClient.isReasoningModel(config.model) ? 2000 : 600,
        temperature: config.temperature ?? 0.7,
      });
      if (!result.success) return { success: false, error: result.error };
      const insights = this.parseInsights(result.text);

      // Cache the results
      await this.cacheInsights(insights);

      return { success: true, insights };
    } catch (error) {
      logger.error('AI insights error', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Parse AI response into insights array
   */
  static parseInsights(content) {
    if (!content) {
      logger.warn('No content to parse');
      return [{ type: 'info', text: 'No insights available' }];
    }

    logger.debug('Parsing content:', content.substring(0, 100) + '...');

    // Remove markdown code blocks if present
    let cleanedContent = content.trim();

    // Remove ```json and ``` wrappers (more aggressive pattern)
    cleanedContent = cleanedContent.replace(/^```+\s*(?:json|JSON)?\s*\n?/gm, '');
    cleanedContent = cleanedContent.replace(/\n?```+\s*$/gm, '');
    cleanedContent = cleanedContent.trim();

    // Try to extract JSON array from content (in case there's extra text before/after)
    const jsonArrayMatch = cleanedContent.match(/\[[\s\S]*\]/);
    if (jsonArrayMatch) {
      cleanedContent = jsonArrayMatch[0];
    }

    logger.debug('Cleaned content:', cleanedContent.substring(0, 100) + '...');

    // Try parsing with progressively more aggressive fixes
    const parseAttempts = [
      // Attempt 1: Parse as-is
      () => JSON.parse(cleanedContent),

      // Attempt 2: Fix trailing commas before ] or }
      () => JSON.parse(cleanedContent.replace(/,\s*([\]}])/g, '$1')),

      // Attempt 3: Fix unescaped quotes in text values
      () => {
        // Replace problematic characters in text values
        let fixed = cleanedContent;
        // Fix smart quotes
        fixed = fixed.replace(/[\u201C\u201D]/g, '\\"');
        fixed = fixed.replace(/[\u2018\u2019]/g, "'");
        // Fix trailing commas
        fixed = fixed.replace(/,\s*([\]}])/g, '$1');
        return JSON.parse(fixed);
      },

      // Attempt 4: Extract individual objects and reconstruct array
      () => {
        const objects = [];
        // Match individual insight objects
        const objectPattern =
          /\{\s*"type"\s*:\s*"([^"]+)"\s*,\s*"text"\s*:\s*"([^"]*(?:\\.[^"]*)*)"\s*\}/g;
        let match;
        while ((match = objectPattern.exec(cleanedContent)) !== null) {
          objects.push({ type: match[1], text: match[2].replace(/\\"/g, '"') });
        }
        if (objects.length > 0) return objects;
        throw new Error('No objects found');
      },

      // Attempt 5: More lenient object extraction (handles unescaped quotes in text)
      () => {
        const objects = [];
        // Split by }, and process each
        const parts = cleanedContent.split(/\}\s*,?\s*(?=\{|\])/);
        for (const part of parts) {
          const typeMatch = part.match(/"type"\s*:\s*"(warning|suggestion|info)"/);
          const textMatch = part.match(/"text"\s*:\s*"([\s\S]*?)(?:"\s*\}?$|(?=",?\s*"type"))/);
          if (typeMatch && textMatch) {
            objects.push({
              type: typeMatch[1],
              text: textMatch[1].replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim(),
            });
          }
        }
        if (objects.length > 0) return objects;
        throw new Error('No objects found with lenient parsing');
      },
    ];

    for (let i = 0; i < parseAttempts.length; i++) {
      try {
        const parsed = parseAttempts[i]();

        // Ensure it's an array
        if (Array.isArray(parsed)) {
          logger.debug(
            `Successfully parsed array with ${parsed.length} insights (attempt ${i + 1})`
          );
          // Validate and clean each insight
          return parsed
            .filter(item => item && typeof item === 'object')
            .map(item => ({
              type: ['warning', 'suggestion', 'info'].includes(item.type) ? item.type : 'info',
              text: String(item.text || '').trim(),
            }))
            .filter(item => item.text.length > 0);
        } else if (typeof parsed === 'object' && parsed !== null) {
          // If it's a single object or has insights key, handle it
          if (parsed.insights && Array.isArray(parsed.insights)) {
            logger.debug(`Extracted insights array from object (attempt ${i + 1})`);
            return parsed.insights;
          }
          logger.debug(`Wrapped single object into array (attempt ${i + 1})`);
          return [parsed];
        }
      } catch (e) {
        logger.debug(`Parse attempt ${i + 1} failed:`, e.message);
      }
    }

    logger.error('All JSON parse attempts failed');
    logger.debug('Raw content that failed:', cleanedContent);

    // Final fallback: Try to extract meaningful insights from text
    const lines = content.split('\n').filter(line => {
      const trimmed = line.trim();
      // Skip empty lines and lines that look like JSON syntax
      return trimmed && !trimmed.match(/^[[\]{},]*$/) && trimmed.length > 10;
    });

    if (lines.length > 0) {
      logger.debug('Using text fallback with', lines.length, 'lines');
      return lines
        .slice(0, 5)
        .map(line => {
          const text = line
            .replace(/^[-•*]\s*/, '') // Remove bullet points
            .replace(/^["'{}[\]]+/, '') // Remove leading JSON chars
            .replace(/["'{}[\]]+$/, '') // Remove trailing JSON chars
            .replace(/^(type|text)\s*:\s*/i, '') // Remove field names
            .replace(/^(warning|suggestion|info)\s*[,:]?\s*/i, '') // Remove type values
            .trim();

          // Determine type from content
          let type = 'info';
          if (/warning|concern|careful|attention|alert/i.test(line)) type = 'warning';
          else if (/suggest|recommend|consider|try|could/i.test(line)) type = 'suggestion';

          return { type, text };
        })
        .filter(item => item.text.length > 5);
    }

    return [{ type: 'info', text: 'Unable to parse insights from AI response' }];
  }

  /**
   * Generate local insights without AI (fallback)
   */
  static generateLocalInsights(events) {
    const insights = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Filter to today's events
    const todayEvents = events.filter(e => {
      const start = new Date(e.startTime);
      return start >= today && start < tomorrow;
    });

    // Insight: Meeting count
    if (todayEvents.length >= AI_CONFIG.MAX_MEETINGS_FOR_CONCERN) {
      insights.push({
        type: 'warning',
        text: `You have ${todayEvents.length} meetings today. Consider declining non-essential ones.`,
      });
    } else if (todayEvents.length === 0) {
      insights.push({
        type: 'info',
        text: 'No meetings scheduled for today. Great time for focused work!',
      });
    }

    // Insight: Total meeting time
    const totalMinutes = todayEvents.reduce((sum, e) => {
      const start = new Date(e.startTime);
      const end = new Date(e.endTime || start);
      return sum + (end - start) / 60000;
    }, 0);

    if (totalMinutes > 300) {
      // More than 5 hours
      insights.push({
        type: 'warning',
        text: `${Math.round(totalMinutes / 60)} hours in meetings today. Schedule breaks!`,
      });
    }

    // Insight: Find focus blocks
    const focusBlocks = this.findFocusBlocks(todayEvents);
    if (focusBlocks.length > 0) {
      const block = focusBlocks[0];
      insights.push({
        type: 'suggestion',
        text: `Focus block available: ${block.start} - ${block.end} (${block.duration}h)`,
      });
    }

    // Insight: Back-to-back meetings
    const backToBack = this.findBackToBackMeetings(todayEvents);
    if (backToBack > 2) {
      insights.push({
        type: 'warning',
        text: `${backToBack} back-to-back meetings detected. Consider adding buffer time.`,
      });
    }

    return insights;
  }

  /**
   * Find available focus blocks
   */
  static findFocusBlocks(events) {
    const blocks = [];
    const workStart = AI_CONFIG.DEFAULT_WORK_START_HOUR;
    const workEnd = AI_CONFIG.DEFAULT_WORK_END_HOUR;

    // Sort events by start time
    const sorted = [...events].sort((a, b) => new Date(a.startTime) - new Date(b.startTime));

    let currentTime = new Date();
    // If current time is before work start, use work start
    // If current time is after work start, use current time
    const currentHour = currentTime.getHours();
    if (currentHour < workStart) {
      currentTime.setHours(workStart, 0, 0, 0);
    } else if (currentHour >= workEnd) {
      // After work hours, no focus blocks
      return blocks;
    }

    for (const event of sorted) {
      const eventStart = new Date(event.startTime);
      const gapHours = (eventStart - currentTime) / (1000 * 60 * 60);

      if (gapHours >= AI_CONFIG.MIN_FOCUS_BLOCK_HOURS) {
        blocks.push({
          start: currentTime.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
          end: eventStart.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
          duration: Math.round(gapHours * 10) / 10,
        });
      }

      const eventEnd = new Date(event.endTime || eventStart);
      if (eventEnd > currentTime) {
        currentTime = eventEnd;
      }
    }

    // Check gap after last meeting until end of day
    const endOfDay = new Date();
    endOfDay.setHours(workEnd, 0, 0, 0);
    const finalGap = (endOfDay - currentTime) / (1000 * 60 * 60);

    if (finalGap >= AI_CONFIG.MIN_FOCUS_BLOCK_HOURS && currentTime < endOfDay) {
      blocks.push({
        start: currentTime.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
        end: endOfDay.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
        duration: Math.round(finalGap * 10) / 10,
      });
    }

    return blocks;
  }

  /**
   * Count back-to-back meetings
   */
  static findBackToBackMeetings(events) {
    const sorted = [...events].sort((a, b) => new Date(a.startTime) - new Date(b.startTime));

    let count = 0;
    for (let i = 1; i < sorted.length; i++) {
      const prevEnd = new Date(sorted[i - 1].endTime || sorted[i - 1].startTime);
      const currStart = new Date(sorted[i].startTime);
      const gap = (currStart - prevEnd) / 60000; // minutes

      if (gap <= 5) {
        // 5 minutes or less gap
        count++;
      }
    }

    return count;
  }

  /**
   * Prepare meetings summary for AI
   */
  static prepareMeetingsSummary(events) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return events
      .filter(e => new Date(e.startTime) >= today)
      .map(e => {
        const start = new Date(e.startTime);
        const end = new Date(e.endTime || start);
        const duration = Math.round((end - start) / 60000);
        return `- ${start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}: ${e.title} (${duration} min, ${e.attendees?.length || 0} attendees)`;
      })
      .join('\n');
  }

  /**
   * Cache insights
   */
  static async cacheInsights(insights) {
    await chrome.storage.local.set({
      [AI_CONFIG.INSIGHTS_CACHE_KEY]: {
        insights,
        timestamp: Date.now(),
      },
    });
  }

  /**
   * Get cached insights
   */
  static async getCachedInsights() {
    const data = await chrome.storage.local.get(AI_CONFIG.INSIGHTS_CACHE_KEY);
    return data[AI_CONFIG.INSIGHTS_CACHE_KEY] || null;
  }

  /**
   * Check if cache is expired
   */
  static isCacheExpired(timestamp) {
    return Date.now() - timestamp > AI_CONFIG.CACHE_DURATION_MS;
  }
}
