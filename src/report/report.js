/** Weekly report page: the generated report plus Print and Save buttons. */

import { h } from '../ui/dom.js';
import { logger } from '../utils/logger.js';
import { ReportGenerator } from '../utils/report-generator.js';

try {
  const report = new DOMParser().parseFromString(
    await ReportGenerator.generateWeeklyReport(),
    'text/html'
  );
  document.head.append(...report.querySelectorAll('style'));
  document.body.replaceChildren(
    h(
      'div',
      { class: 'toolbar' },
      h('button', { onClick: () => window.print() }, 'Print'),
      h('button', { onClick: () => ReportGenerator.downloadReport() }, 'Save as a file')
    ),
    ...report.body.childNodes
  );
} catch (error) {
  logger.error('Report failed', error);
  document.body.textContent = 'The report could not be made. Close this tab and open it again.';
}
