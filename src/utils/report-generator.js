/**
 * Report Generator - Creates weekly meeting reports
 */

import { DurationTracker } from './duration-tracker.js';
import { logger } from '../utils/logger.js';
import { fromDateKey } from './local-date.js';

const escapeHtml = text =>
  String(text ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

export class ReportGenerator {
  /**
   * Generate weekly report HTML
   * @returns {Promise<string>} HTML content
   */
  static async generateWeeklyReport() {
    const stats = await DurationTracker.getStatistics();
    const breakdown = await DurationTracker.getWeeklyBreakdown();
    const platformBreakdown = await DurationTracker.getPlatformBreakdown();

    const today = new Date();
    const weekStart = new Date(today);
    weekStart.setDate(weekStart.getDate() - 6);

    const reportHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>PingMeet Weekly Report</title>
  <style>
    :root { color-scheme: light dark; --ink: #14233a; --muted: #55637a; --paper: #f6f7fa; --line: #d8dee8; --bar: #1f5fbf; }
    @media (prefers-color-scheme: dark) {
      :root { --ink: #eef2f8; --muted: #a5b3c7; --paper: #0f1b2d; --line: #2a3c57; --bar: #8fbdf0; }
    }
    body { max-width: 640px; margin: 48px auto; padding: 0 24px; background: var(--paper); color: var(--ink); font: 400 14px/20px system-ui, sans-serif; font-variant-numeric: tabular-nums; }
    h1, h2, p, ul, dl, dd { margin: 0; padding: 0; }
    h1, h2 { font: 600 20px/24px system-ui, sans-serif; }
    .header p, .stat-card dt, .footer { color: var(--muted); }
    .stat-card { padding: 32px 0; }
    .total { font: 600 72px/72px system-ui, sans-serif; letter-spacing: -0.03em; }
    .facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 24px; }
    .facts dd { font-weight: 600; }
    .section { padding: 24px 0; border-top: 1px solid var(--line); }
    .section h2 { margin-bottom: 16px; }
    .bar-row { display: grid; grid-template-columns: 64px 1fr 64px; align-items: center; gap: 16px; min-height: 32px; }
    .bar-chart .bar-fill { height: 16px; min-width: 1px; background: var(--bar); }
    .bar-value { text-align: right; }
    .platform-list { list-style: none; }
    .platform-item { display: flex; justify-content: space-between; min-height: 32px; }
    .toolbar { display: flex; gap: 8px; margin-bottom: 32px; }
    .toolbar button { min-height: 40px; padding: 0 16px; border: 1px solid var(--muted); border-radius: 8px; background: transparent; color: inherit; font: 600 14px/20px system-ui, sans-serif; cursor: pointer; }
    .toolbar button:focus-visible { outline: 2px solid var(--bar); outline-offset: 2px; }
    @media print { .toolbar { display: none; } }
  </style>
</head>
<body>
  <div class="header">
    <h1>Weekly Meeting Report</h1>
    <p>${this.formatDate(weekStart)} to ${this.formatDate(today)}</p>
  </div>

  <div class="stat-card">
    <p class="total">${stats.week.formatted}</p>
    <p>in meetings you joined with PingMeet</p>
    <dl class="facts">
      <div><dt>Number of Meetings</dt><dd>${stats.week.meetingCount}</dd></div>
      <div><dt>Daily Average</dt><dd>${DurationTracker.formatDuration(stats.week.dailyAverage)}</dd></div>
      <div><dt>Average length</dt><dd>${stats.averageMeetingLength.formatted}</dd></div>
    </dl>
  </div>

  <div class="section">
    <h2>Daily Breakdown</h2>
    <div class="bar-chart">
      ${this.renderDailyBreakdown(breakdown)}
    </div>
  </div>

  <div class="section">
    <h2>Meeting Platforms</h2>
    <ul class="platform-list">
      ${this.renderPlatformBreakdown(platformBreakdown)}
    </ul>
  </div>

  <div class="section">
    <h2>Insights</h2>
    ${this.generateInsights(stats, breakdown, platformBreakdown)}
  </div>

  <p class="footer">Made by PingMeet on ${this.formatDateTime(today)}</p>
</body>
</html>
    `;

    return reportHtml;
  }

  /**
   * Render daily breakdown bars
   */
  static renderDailyBreakdown(breakdown) {
    const maxMinutes = Math.max(...Object.values(breakdown));
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    return Object.entries(breakdown)
      .map(([date, minutes]) => {
        const dateObj = fromDateKey(date);
        const dayName = days[dateObj.getDay()];
        const percentage = maxMinutes > 0 ? (minutes / maxMinutes) * 100 : 0;
        const formatted = DurationTracker.formatDuration(minutes);

        return `
        <div class="bar-row">
          <div class="bar-label">${dayName} ${dateObj.getDate()}</div>
          <div class="bar-container">
            <div class="bar-fill" style="width: ${percentage}%"></div>
          </div>
          <div class="bar-value">${formatted}</div>
        </div>
      `;
      })
      .join('');
  }

  /**
   * Render platform breakdown
   */
  static renderPlatformBreakdown(platformBreakdown) {
    const sorted = Object.entries(platformBreakdown).sort((a, b) => b[1] - a[1]);

    if (sorted.length === 0) {
      return '<li class="platform-item">No platform data available</li>';
    }

    return sorted
      .map(([platform, minutes]) => {
        const formatted = DurationTracker.formatDuration(minutes);
        return `
        <li class="platform-item">
          <span class="platform-name">${escapeHtml(platform)}</span>
          <span class="platform-time">${formatted}</span>
        </li>
      `;
      })
      .join('');
  }

  /**
   * Generate insights
   */
  static generateInsights(stats, breakdown, platformBreakdown) {
    const insights = [];

    // Most productive day
    const maxDay = Object.entries(breakdown).reduce(
      (max, [date, minutes]) => (minutes > max.minutes ? { date, minutes } : max),
      { date: null, minutes: 0 }
    );

    if (maxDay.date) {
      const dayName = fromDateKey(maxDay.date).toLocaleDateString('en-US', { weekday: 'long' });
      insights.push(
        `<strong>Busiest Day:</strong> ${dayName} with ${DurationTracker.formatDuration(maxDay.minutes)} in meetings`
      );
    }

    // Light day
    const minDay = Object.entries(breakdown).reduce(
      (min, [date, minutes]) =>
        minutes > 0 && (min.minutes === 0 || minutes < min.minutes) ? { date, minutes } : min,
      { date: null, minutes: 0 }
    );

    if (minDay.date) {
      const dayName = fromDateKey(minDay.date).toLocaleDateString('en-US', { weekday: 'long' });
      insights.push(
        `<strong>Lightest Day:</strong> ${dayName} with ${DurationTracker.formatDuration(minDay.minutes)} in meetings`
      );
    }

    // Most used platform
    const topPlatform = Object.entries(platformBreakdown).sort((a, b) => b[1] - a[1])[0];
    if (topPlatform) {
      insights.push(
        `<strong>Top Platform:</strong> ${escapeHtml(topPlatform[0])} (${DurationTracker.formatDuration(topPlatform[1])})`
      );
    }

    // Longest meeting
    if (stats.longestMeeting.minutes > 0) {
      insights.push(
        `<strong>Longest Meeting:</strong> ${stats.longestMeeting.formatted} - "${escapeHtml(stats.longestMeeting.title)}"`
      );
    }

    // Weekly average
    insights.push(
      `<strong>Daily Average:</strong> ${DurationTracker.formatDuration(stats.week.dailyAverage)} per day`
    );

    return insights.map(i => `<p>${i}</p>`).join('');
  }

  /**
   * Format date for display
   */
  static formatDate(date) {
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }

  /**
   * Format datetime for display
   */
  static formatDateTime(date) {
    return date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /**
   * Download report as HTML file
   */
  static async downloadReport() {
    try {
      const html = await this.generateWeeklyReport();
      const blob = new Blob([html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);

      const today = new Date();
      const filename = `PingMeet-Weekly-Report-${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}.html`;

      // Download using Chrome downloads API
      await chrome.downloads.download({
        url: url,
        filename: filename,
        saveAs: true,
      });

      logger.debug(`Report downloaded as ${filename}`);
    } catch (error) {
      logger.error('Error downloading report', error);
      throw error;
    }
  }

  /**
   * Open report in new tab
   */
  static async openReport() {
    try {
      // An extension page, not a blob: the extension CSP blocks a blob's inline
      // script, which is why the Print button never appeared.
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/report/report.html') });

      logger.debug('Report opened in new tab');
    } catch (error) {
      logger.error('Error opening report', error);
      throw error;
    }
  }
}
