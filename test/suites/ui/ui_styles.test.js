'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

function parseHexColor(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function relLuminance([r, g, b]) {
  const [rl, gl, bl] = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatio(hexA, hexB) {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  assert.ok(a && b, `Invalid hex colors: ${hexA}, ${hexB}`);
  const l1 = relLuminance(a);
  const l2 = relLuminance(b);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function extractThemeBlocks(cssText) {
  const blocks = {};
  const re = /\[data-theme="(light|dark|sepia|green|custom)"\]\s*\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(cssText)) !== null) {
    const vars = {};
    for (const vm of m[2].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[vm[1]] = vm[2].trim();
    }
    blocks[m[1]] = vars;
  }
  return blocks;
}

test.describe('统一 themes.css 设计系统与 WCAG AA 对比度校验', () => {
  test.it('themes.css 五套主题核心文字/背景/强调色全部满足 WCAG AA >= 4.5:1 对比度', () => {
    const css = fs.readFileSync('src/styles/themes.css', 'utf8');
    const themes = extractThemeBlocks(css);
    for (const name of ['light', 'dark', 'sepia', 'green', 'custom']) {
      const t = themes[name];
      assert.ok(t, `themes.css 缺少 [data-theme="${name}"] 定义`);
      for (const bgKey of ['--bg-primary', '--bg-secondary', '--bg-sidebar']) {
        for (const fgKey of ['--text-primary', '--text-secondary', '--text-muted', '--text-accent']) {
          const ratio = contrastRatio(t[fgKey], t[bgKey]);
          assert.ok(ratio >= 4.5, `${name} ${fgKey}(${t[fgKey]}) on ${bgKey}(${t[bgKey]}) contrast=${ratio.toFixed(2)} < 4.5`);
        }
      }
      const readerRatio = contrastRatio(t['--reader-text'], t['--reader-bg']);
      assert.ok(readerRatio >= 4.5, `${name} --reader-text on --reader-bg contrast=${readerRatio.toFixed(2)} < 4.5`);
      const accentBtnRatio = contrastRatio('#ffffff', t['--accent-btn-bg']);
      assert.ok(accentBtnRatio >= 4.5, `${name} #ffffff on --accent-btn-bg(${t['--accent-btn-bg']}) contrast=${accentBtnRatio.toFixed(2)} < 4.5`);
    }
  });

  test.it('三入口统一复用 ../styles/themes.css 且抽屉使用 GPU transform 动画', () => {
    for (const htmlFile of ['src/home/home.html', 'src/popup/popup.html', 'src/reader/reader.html']) {
      const html = fs.readFileSync(htmlFile, 'utf8');
      assert.ok(html.includes('../styles/themes.css'), `${htmlFile} 必须引入 ../styles/themes.css`);
    }
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    assert.ok(!homeCss.includes('#0f172a') && !homeCss.includes('.badge-yellow {\n  background: #fef3c7'), 'home.css 不得保留割裂双套色板或硬编码 badge 色值');

    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    assert.ok(readerCss.includes('transform: translateX(-100%)'), 'reader.css .sidebar 应使用 GPU transform: translateX');
    assert.ok(readerCss.includes('transform: translateX(100%)'), 'reader.css 右侧抽屉应使用 GPU transform: translateX');
    assert.match(readerCss, /\.selection-toolbar\s*\{\s*position:\s*fixed;/);
    assert.match(readerCss, /\.note-popup\s*\{\s*position:\s*fixed;/);
  });
});
