/**
 * test/suites/ui/ui_styles.test.js
 *
 * 包含 全局样式、主题变量、WCAG AA 对比度与 CSS class 辅助类的检查
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

function parseHexColor(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
  if (!m) return null;
  return [
    parseInt(m[1].slice(0, 2), 16),
    parseInt(m[1].slice(2, 4), 16),
    parseInt(m[1].slice(4, 6), 16)
  ];
}

function relativeLuminance([r, g, b]) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA, hexB) {
  const la = relativeLuminance(parseHexColor(hexA));
  const lb = relativeLuminance(parseHexColor(hexB));
  const [bright, dark] = la > lb ? [la, lb] : [lb, la];
  return (bright + 0.05) / (dark + 0.05);
}

function extractThemeBlock(css, themeName) {
  const pattern = new RegExp(`\\[data-theme="${themeName}"\\]\\s*\\{([\\s\\S]*?)\\}`);
  const match = pattern.exec(css);
  assert.ok(match, `themes.css 应包含 [data-theme="${themeName}"] 块`);
  const vars = {};
  for (const m of match[1].matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

test.describe('样式与辅助类检查', () => {
  test.it('Reader 不保留无调用方的 toolbar.hidden 旧样式', () => {
    const css = fs.readFileSync('src/reader/reader.css', 'utf8');
    assert.ok(!css.includes('.toolbar.hidden'));
  });

  test.it('S-2: themes.css 提供 [data-theme="custom"] 主题变量块与 color-mix 派生', () => {
    const css = fs.readFileSync('src/styles/themes.css', 'utf8');
    assert.ok(css.includes('[data-theme="custom"]'));
    assert.ok(css.includes('--reader-bg'));
    assert.ok(css.includes('--reader-text'));
    assert.ok(css.includes('color-mix(in srgb'));
  });

  test.it('F-4c/C-11: reader.css 与 themes.css 提供完整的 is-hidden/is-visible 辅助类组', () => {
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    assert.ok(readerCss.includes('.welcome-screen.is-hidden'));
    assert.ok(readerCss.includes('.reader-main.is-visible'));
    assert.ok(readerCss.includes('.bottom-bar.is-visible'));
    assert.ok(readerCss.includes('.loading-overlay.is-hidden'));
    assert.match(themesCss, /\.drag-overlay\.is-hidden\s*\{[^}]*display:\s*none\s*!important;/s);
    assert.ok(readerCss.includes('.custom-theme-options.is-visible'));
  });

  test.it('4 套预设主题 (light/dark/sepia/green) 文本对比度均满足 WCAG AA (>= 4.5:1)', () => {
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    for (const themeName of ['light', 'dark', 'sepia', 'green']) {
      const vars = extractThemeBlock(themesCss, themeName);
      const pairs = [
        ['--text-primary', '--bg-primary'],
        ['--text-secondary', '--bg-primary'],
        ['--text-muted', '--bg-primary'],
        ['--reader-text', '--reader-bg']
      ];
      for (const [fgKey, bgKey] of pairs) {
        const fg = vars[fgKey];
        const bg = vars[bgKey];
        assert.ok(parseHexColor(fg), `${themeName} ${fgKey} 应为 6 位 Hex 颜色`);
        assert.ok(parseHexColor(bg), `${themeName} ${bgKey} 应为 6 位 Hex 颜色`);
        const ratio = contrastRatio(fg, bg);
        assert.ok(
          ratio >= 4.5,
          `${themeName} ${fgKey}(${fg}) vs ${bgKey}(${bg}) 对比度为 ${ratio.toFixed(2)}:1，低于 WCAG AA 4.5:1`
        );
      }
    }
  });

  test.it('高频动画元素避免使用 transition: all 以防止多余合成重绘', () => {
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');

    assert.ok(!homeCss.includes('--transition: all'));
    assert.ok(homeCss.includes('--transition: background-color'));

    assert.match(readerCss, /\.nav-arrow\s*\{[^}]*transition:\s*opacity[^;]+background/s);
    assert.match(readerCss, /\.toc-item\s*\{[^}]*transition:\s*background[^;]+color/s);
    assert.match(readerCss, /\.sidebar-close\s*\{[^}]*transition:\s*background[^;]+color/s);
  });

  test.it('4 套预设主题扩展控件 (--text-accent / 按钮白字 / --toc-active-bg) 均满足 WCAG AA (>= 4.5:1)', () => {
    const mixHex = (fgHex, bgHex, alpha) => {
      const fg = parseHexColor(fgHex);
      const bg = parseHexColor(bgHex);
      const toHex = (n) => Math.round(n).toString(16).padStart(2, '0');
      const r = fg[0] * alpha + bg[0] * (1 - alpha);
      const g = fg[1] * alpha + bg[1] * (1 - alpha);
      const b = fg[2] * alpha + bg[2] * (1 - alpha);
      return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    };

    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    const alphaByTheme = { light: 0.1, dark: 0.14, sepia: 0.12, green: 0.12 };
    for (const themeName of ['light', 'dark', 'sepia', 'green']) {
      const vars = extractThemeBlock(themesCss, themeName);
      const accent = vars['--text-accent'];
      const btnBg = vars['--accent-btn-bg'];
      const bgPrimary = vars['--bg-primary'];
      const bgSidebar = vars['--bg-sidebar'];
      assert.ok(contrastRatio(accent, bgPrimary) >= 4.5, `${themeName} --text-accent vs --bg-primary`);
      assert.ok(contrastRatio(accent, bgSidebar) >= 4.5, `${themeName} --text-accent vs --bg-sidebar`);
      assert.ok(contrastRatio('#ffffff', btnBg) >= 4.5, `${themeName} white text on --accent-btn-bg`);
      const tocBg = mixHex(accent, bgSidebar, alphaByTheme[themeName]);
      assert.ok(contrastRatio(accent, tocBg) >= 4.5, `${themeName} --text-accent on --toc-active-bg`);
    }
  });

  test.it('Home (light/dark) 标注徽章/笔记/导航与 Popup/Welcome/ensureReadableTheme 满足 WCAG AA (>= 4.5:1)', () => {
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    for (const themeName of ['light', 'dark']) {
      const vars = extractThemeBlock(homeCss, themeName);
      assert.ok(contrastRatio(vars['--text-secondary'], vars['--panel-bg']) >= 4.5, `home ${themeName} --text-secondary`);
      assert.ok(contrastRatio(vars['--accent-color'], vars['--panel-bg']) >= 4.5, `home ${themeName} --accent-color`);
      assert.ok(contrastRatio(vars['--text-secondary'], vars['--hover-bg']) >= 4.5, `home ${themeName} .annotation-note`);
    }

    const badgeChecks = [
      ['#5c4800', '#fef3c7'], // light yellow
      ['#14532d', '#dcfce7'], // light green
      ['#1e3a8a', '#dbeafe'], // light blue
      ['#7f1d1d', '#fee2e2'], // light red
      ['#334155', '#e2e8f0'], // light note
      ['#fde047', '#422006'], // dark yellow
      ['#86efac', '#052e16'], // dark green
      ['#93c5fd', '#172554'], // dark blue
      ['#fca5a5', '#450a0a'], // dark red
      ['#e2e8f0', '#334155']  // dark note
    ];
    for (const [fg, bg] of badgeChecks) {
      assert.ok(contrastRatio(fg, bg) >= 4.5, `badge ${fg} on ${bg}`);
    }

    const popupHtml = fs.readFileSync('src/popup/popup.html', 'utf8');
    assert.ok(popupHtml.includes('#a8b2d1'));
    assert.ok(popupHtml.includes('#ff7b91'));
    assert.ok(popupHtml.includes('#9aa5c4'));
    assert.ok(contrastRatio('#a8b2d1', '#16213e') >= 4.5);
    assert.ok(contrastRatio('#ff7b91', '#242437') >= 4.5);
    assert.ok(contrastRatio('#9aa5c4', '#16213e') >= 4.5);
    assert.ok(contrastRatio('#fca5a5', '#450a0a') >= 4.5);

    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    assert.ok(readerCss.includes('#9aa5c4'));
    assert.ok(contrastRatio('#9aa5c4', '#16213e') >= 4.5);

    // ensureReadableTheme 对中等亮度 #b8b8b8 背景能选择更高对比度前景色 (>= 4.5:1)
    const { loadWindowScript, createMockDocument } = require('../../helpers/browser_env');
    const origDoc = global.document;
    global.document = createMockDocument([]).document;
    try {
      loadWindowScript('src/utils/utils.js');
      loadWindowScript('src/reader/reader-runtime.js');
      loadWindowScript('src/reader/reader-ui.js');
      const state = global.ReaderRuntime.createReaderState();
      state.prefs = { theme: 'custom', customBg: '#b8b8b8', customText: '#c0c0c0' };
      const ui = global.ReaderUi.createReaderUi({ state });
      const res = ui.getActiveThemeColors('custom');
      assert.ok(contrastRatio(res.color, res.bg) >= 4.5, `getActiveThemeColors(${res.bg}) = ${res.color}`);
    } finally {
      global.document = origDoc;
    }
  });

  test.it('dialog.annotation-popup 不覆写 reader.css 宽高约束，且顶栏窄屏不溢出', () => {
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');

    const imgOverlayAndPopupCombined = /dialog\.image-viewer-overlay[\s\S]*?dialog\.annotation-popup\s*\{[^}]*max-width:\s*none/.test(themesCss);
    assert.equal(imgOverlayAndPopupCombined, false, 'themes.css 不得对 dialog.annotation-popup 设置 max-width: none');
    assert.match(themesCss, /dialog\.annotation-popup\s*\{[^}]*margin:\s*0/s, 'themes.css 应显式清除 dialog 默认 auto margin');

    assert.match(readerCss, /\.toolbar-left\s*(?:,\s*\.toolbar-right)?\s*\{[^}]*min-width:\s*0/s, '.toolbar-left 需允许 flex 子项收缩以启用省略号截断');
    assert.match(readerCss, /\.toolbar-right\s*\{[^}]*flex-shrink:\s*0/s, '.toolbar-right 按钮组应禁止被标题挤出视口');
    assert.match(readerCss, /\.toolbar-btn\s*\{[^}]*flex-shrink:\s*0/s, '.toolbar-btn 应设 flex-shrink: 0');
  });
});
