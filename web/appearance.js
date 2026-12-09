'use strict';

(() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const storageKey = 'taikun-books:appearance';
  const defaults = {
    'navbar-position': 'horizontal',
    scheme: 'light',
    'theme-primary': 'books',
    'theme-font': 'sans-serif',
    'theme-base': 'mist',
  };
  const schemes = {
    auto: ['auto', 'default'],
    light: ['light', 'default'],
    dark: ['dark', 'default'],
    'dark-nav': ['light', 'dark'],
    colored: ['light', 'primary'],
  };
  const options = {
    'navbar-position': ['horizontal', 'vertical'],
    scheme: Object.keys(schemes),
    'theme-primary': [
      'books', 'blue', 'azure', 'indigo', 'purple', 'pink', 'red', 'orange',
      'yellow', 'lime', 'green', 'teal', 'cyan', 'inverted',
    ],
    'theme-font': ['sans-serif', 'serif', 'monospace', 'comic'],
    'theme-base': ['slate', 'gray', 'zinc', 'neutral', 'stone', 'mist'],
  };

  function load() {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey));
      return Object.fromEntries(
        Object.entries(defaults).map(([key, fallback]) => [
          key,
          options[key].includes(stored?.[key]) ? stored[key] : fallback,
        ]),
      );
    } catch {
      return { ...defaults };
    }
  }

  let settings = load();
  function applyTheme() {
    const [theme, navbar] = schemes[settings.scheme];
    root.dataset.bsTheme = theme === 'auto' ? (system.matches ? 'dark' : 'light') : theme;
    root.dataset.bsNavbarTheme = navbar;
    for (const key of ['navbar-position', 'theme-primary', 'theme-font', 'theme-base']) {
      root.setAttribute('data-bs-' + key, settings[key]);
    }
  }

  applyTheme();
  system.addEventListener('change', applyTheme);

  document.addEventListener('DOMContentLoaded', () => {
    const panel = document.getElementById('books-customize');
    const navbar = document.getElementById('books-navbar');
    const controls = panel.querySelectorAll('input[name], select[name]');

    function render() {
      applyTheme();
      navbar.classList.toggle('navbar-vertical', settings['navbar-position'] === 'vertical');
      for (const control of controls) {
        if (control.type === 'radio') control.checked = settings[control.name] === control.value;
        else control.value = settings[control.name];
      }
    }

    panel.addEventListener('change', ({ target }) => {
      if (!options[target.name]?.includes(target.value)) return;
      settings[target.name] = target.value;
      try {
        localStorage.setItem(storageKey, JSON.stringify(settings));
      } catch {
        // Preferences still apply in this tab when browser storage is blocked.
      }
      render();
    });

    document.getElementById('books-reset-appearance').addEventListener('click', () => {
      settings = { ...defaults };
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // The default preferences still apply in this tab.
      }
      render();
    });

    window.addEventListener('storage', (event) => {
      if (event.key !== storageKey && event.key !== null) return;
      settings = load();
      render();
    });
    render();
  });
})();
