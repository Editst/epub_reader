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
});
