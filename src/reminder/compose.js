/** Draft an email to the other people in a meeting. The user still presses Send. */

/** Everyone but the user, and nobody who already said no. */
export function recipientsOf(event) {
  return (event.attendees || [])
    .filter(a => !a.self && a.responseStatus !== 'declined')
    .map(a => a.email)
    .filter(email => typeof email === 'string' && email.includes('@'));
}

/**
 * @param {'google'|'outlook'} provider the calendar the meeting came from
 */
export function composeUrl(provider, { to, subject, body }) {
  const params =
    provider === 'outlook'
      ? { to: to.join(';'), subject, body }
      : { view: 'cm', fs: '1', to: to.join(','), su: subject, body };
  const base =
    provider === 'outlook'
      ? 'https://outlook.office.com/mail/deeplink/compose'
      : 'https://mail.google.com/mail/';
  // encodeURIComponent, not URLSearchParams: mail clients show "+" literally.
  const query = Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
  return `${base}?${query}`;
}
