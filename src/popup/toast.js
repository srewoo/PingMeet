import { $ } from '../ui/dom.js';

let timer;

/** Say what happened, in the popup itself. alert() steals focus and closes it. */
export function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(timer);
  timer = setTimeout(() => el.classList.add('hidden'), 6000);
}

/**
 * Ask for a second click on the same button before doing something that can't
 * be undone. Goes back to normal after a few seconds.
 */
export function confirmOnButton(button, question, action) {
  const label = button.textContent;
  let armed = null;
  const reset = () => {
    clearTimeout(armed);
    armed = null;
    button.textContent = label;
  };
  button.addEventListener('click', async () => {
    if (!armed) {
      button.textContent = question;
      armed = setTimeout(reset, 5000);
      return;
    }
    reset();
    button.disabled = true;
    try {
      await action();
    } finally {
      button.disabled = false;
    }
  });
}
