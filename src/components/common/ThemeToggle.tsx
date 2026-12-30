import { Moon, Sun } from 'lucide-react';
import { useSyncExternalStore } from 'react';

const key = 'awkum:theme';
const change = 'awkum:theme-change';

function isDark() {
  return document.documentElement.dataset.theme === 'dark';
}

function apply(dark: boolean) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#141517' : '#493222');
  window.dispatchEvent(new Event(change));
}

function subscribe(update: () => void) {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const sync = () => {
    try {
      const saved = localStorage.getItem(key);
      apply(saved ? saved === 'dark' : media.matches);
    } catch { /* Keep the current tab's preference when storage is blocked. */ }
  };
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) sync();
  };
  window.addEventListener(change, update);
  window.addEventListener('storage', storage);
  media.addEventListener('change', sync);
  return () => {
    window.removeEventListener(change, update);
    window.removeEventListener('storage', storage);
    media.removeEventListener('change', sync);
  };
}

export function ThemeToggle() {
  const dark = useSyncExternalStore(subscribe, isDark, () => false);
  const Icon = dark ? Sun : Moon;
  return (
    <button type="button" className="theme-toggle" role="switch"
      aria-label="Dark mode" aria-checked={dark}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      onClick={() => {
        apply(!dark);
        try { localStorage.setItem(key, dark ? 'light' : 'dark'); } catch { /* Session only. */ }
      }}>
      <Icon size={19} strokeWidth={1.9} aria-hidden="true" />
    </button>
  );
}
