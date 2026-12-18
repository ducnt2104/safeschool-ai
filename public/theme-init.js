(function () {
  'use strict';

  var VALID_THEMES = { christmas: 1, default: 1, calm: 1, midnight: 1 };
  var COLOR_META = document.querySelector('meta[name="color-scheme"]');
  var THEME_COLOR_META = document.querySelector('meta[name="theme-color"]');

  var colorMode = 'system';
  var uiTheme = 'christmas';
  var snowEnabled = true;

  try {
    var storedMode = localStorage.getItem('safeschool_color_mode');
    var legacyMode = localStorage.getItem('safeschool_theme');
    if (storedMode === 'dark' || storedMode === 'light' || storedMode === 'system') {
      colorMode = storedMode;
    } else if (legacyMode === 'dark' || legacyMode === 'light') {
      colorMode = legacyMode;
    }

    var storedTheme = localStorage.getItem('safeschool_ui_theme');
    if (storedTheme && VALID_THEMES[storedTheme]) {
      uiTheme = storedTheme;
    }

    var storedSnow = localStorage.getItem('safeschool_snow');
    if (storedSnow === '0' || storedSnow === 'false') {
      snowEnabled = false;
    }
  } catch (e) {}

  var prefersDark = Boolean(
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  var isDark = colorMode === 'dark' || (colorMode !== 'light' && prefersDark);

  var root = document.documentElement;
  root.classList.toggle('dark', isDark);
  root.classList.toggle('light', !isDark);
  root.setAttribute('data-theme', uiTheme);
  root.setAttribute('data-color-mode', colorMode);
  root.setAttribute('data-snow', snowEnabled && uiTheme === 'christmas' ? '1' : '0');

  if (COLOR_META) {
    COLOR_META.content = colorMode === 'dark' || colorMode === 'light' ? colorMode : 'light dark';
  }
  if (THEME_COLOR_META) {
    var themeColors = {
      christmas: isDark ? '#081512' : '#15803d',
      default: isDark ? '#0b1120' : '#0f766e',
      calm: isDark ? '#0d1821' : '#0f766e',
      midnight: isDark ? '#05070b' : '#1d4ed8',
    };
    THEME_COLOR_META.content = themeColors[uiTheme] || '#15803d';
  }
})();
