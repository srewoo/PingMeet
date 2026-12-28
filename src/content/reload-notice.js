/**
 * Shown on a calendar page when the extension was updated underneath it.
 *
 * It asks; it never reloads by itself. The page may hold an unsaved event or
 * a half-written email.
 */
globalThis.PingMeetReloadNotice = function showReloadNotice() {
  if (document.getElementById('pingmeet-reload-notice')) return;

  const box = document.createElement('div');
  box.id = 'pingmeet-reload-notice';
  box.setAttribute('role', 'status');
  box.style.cssText = [
    'position:fixed',
    'top:16px',
    'right:16px',
    'z-index:2147483647',
    'box-sizing:border-box',
    'width:320px',
    'max-width:calc(100vw - 32px)',
    'padding:16px',
    'border-radius:12px',
    'background:#14232c',
    'color:#f3efe6',
    'font:400 14px/20px system-ui,sans-serif',
    'box-shadow:0 8px 24px rgba(10,20,26,.35)',
  ].join(';');

  const text = document.createElement('p');
  text.style.cssText = 'margin:0 0 16px';
  text.textContent =
    'PingMeet was updated. Refresh this page when you are ready so it can keep reading your calendar.';

  const button = (label, primary, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = [
      'min-height:32px',
      'margin-right:8px',
      'padding:0 16px',
      'border-radius:8px',
      'cursor:pointer',
      'font:600 14px/20px system-ui,sans-serif',
      primary ? 'border:0' : 'border:1px solid #6d808a',
      primary ? 'background:#f2a65a' : 'background:transparent',
      primary ? 'color:#14232c' : 'color:#f3efe6',
    ].join(';');
    b.addEventListener('click', onClick);
    return b;
  };

  box.append(
    text,
    button('Refresh page', true, () => window.location.reload()),
    button('Later', false, () => box.remove())
  );
  document.documentElement.appendChild(box);
};
