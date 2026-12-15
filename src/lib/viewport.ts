// Keeps the app inside what's actually visible on touch screens.
//
// Safari on iPhone (the iPhone Duo included) puts the on-screen keyboard over the page without shrinking it, and
// no CSS unit follows the keyboard, so the composer would end up under it. While the keyboard is up, the app's
// height follows the visual viewport (--app-height) and the page is held at the top, so the composer sits right
// above the keyboard. Folding or unfolding the Duo also resizes the visual viewport, and that is handled the same way.

const KEYBOARD_MIN = 120; // a smaller gap is Safari's toolbar or bars, not a keyboard

export function installViewportFix() {
  if (typeof window === 'undefined') return;
  const vv = window.visualViewport;
  if (!vv || !window.matchMedia('(pointer: coarse)').matches) return;
  const root = document.documentElement;
  let frame = 0;

  const update = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const hidden = window.innerHeight - vv.height;
      const editing = isEditable(document.activeElement);
      if (editing && hidden > KEYBOARD_MIN) {
        root.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
        root.dataset.keyboard = '';
        // Safari scrolls the page to show the field; the app now fits the visible part, so bring it back to the top.
        if (window.scrollY || vv.offsetTop) window.scrollTo(0, 0);
      } else if (root.style.getPropertyValue('--app-height')) {
        root.style.removeProperty('--app-height');
        delete root.dataset.keyboard;
        if (window.scrollY) window.scrollTo(0, 0);
      }
    });
  };

  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  window.addEventListener('focusin', update);
  window.addEventListener('focusout', () => setTimeout(update, 50));
  update();
}

function isEditable(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !['checkbox', 'radio', 'range', 'button', 'submit', 'file', 'color'].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}
