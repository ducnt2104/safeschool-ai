(function () {
  'use strict';

  var meta = document.querySelector('meta[name="color-scheme"]');
  var stored = null;
  try {
    stored = localStorage.getItem('safeschool_theme');
  } catch (e) {}
  var isDark =
    stored === 'dark' ||
    (stored !== 'light' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', isDark);
  document.documentElement.classList.toggle('light', !isDark);
  if (meta) {
    meta.content = stored === 'dark' || stored === 'light' ? stored : 'light dark';
  }
})();
