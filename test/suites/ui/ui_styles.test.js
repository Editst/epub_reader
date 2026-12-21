/**
 * test/suites/ui/ui_styles.test.js
 * 全局样式、主题变量、真实解析 CSS 色值计算 WCAG AA 对比度与顶栏/弹窗/图片预览布局契约。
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

function extractRuleDecls(css, selector) {
  const cleaned = String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const out = {};
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(cleaned)) !== null) {
    const selectors = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (selectors.includes(selector.trim().replace(/\s+/g, ' '))) {
      for (const decl of m[2].split(';')) {
        const idx = decl.indexOf(':');
        if (idx === -1) continue;
        const prop = decl.slice(0, idx).trim();
        const val = decl.slice(idx + 1).trim();
        if (prop) out[prop] = val;
      }
    }
  }
  return out;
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

test.describe('样式与 WCAG 对比度契约', () => {
  test.it('S-2: themes.css [data-theme="custom"] 块提供完整自定义变量、color-mix 派生且默认对比度 >= 4.5:1', () => {
    const css = fs.readFileSync('src/styles/themes.css', 'utf8');
    const customBlockMatch = /\[data-theme="custom"\]\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(customBlockMatch, 'themes.css 应定义 [data-theme="custom"] 块');
    const blockBody = customBlockMatch[1];
    assert.ok(blockBody.includes('color-mix(in srgb'), 'custom 块内应使用 color-mix(in srgb 派生辅色');

    const vars = extractThemeBlock(css, 'custom');
    assert.ok(parseHexColor(vars['--reader-bg']), 'custom 块应包含 --reader-bg 6 位 Hex');
    assert.ok(parseHexColor(vars['--reader-text']), 'custom 块应包含 --reader-text 6 位 Hex');
    assert.ok(contrastRatio(vars['--reader-text'], vars['--reader-bg']) >= 4.5);
    assert.ok(contrastRatio(vars['--text-primary'], vars['--bg-primary']) >= 4.5);
    assert.ok(contrastRatio(vars['--text-accent'], vars['--bg-primary']) >= 4.5);
  });

  test.it('F-4c/C-11: is-hidden / is-visible 与图片预览全屏规则就位', () => {
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    assert.ok(readerCss.includes('.welcome-screen.is-hidden'));
    assert.ok(readerCss.includes('.reader-main.is-visible'));
    assert.ok(readerCss.includes('.bottom-bar.is-visible'));
    assert.ok(readerCss.includes('.loading-overlay.is-hidden'));
    assert.match(themesCss, /\.drag-overlay\.is-hidden\s*\{[^}]*display:\s*none\s*!important;/s);
    assert.ok(readerCss.includes('.custom-theme-options.is-visible'));

    // 图片弹窗全屏规则（支持 dialog top-layer 全屏覆写，归属 reader.css）
    assert.match(readerCss, /\.image-viewer-overlay\s*\{[^}]*width:\s*100vw;[^}]*height:\s*100vh;/s);
    assert.match(readerCss, /dialog\.image-viewer-overlay\s*\{[^}]*max-width:\s*none;[^}]*max-height:\s*none;/s);
    assert.equal(themesCss.includes('dialog.image-viewer-overlay'), false, 'reader 专用 dialog 样式不应混入共享 themes.css');
  });

  test.it('4 套预设主题 (light/dark/sepia/green) 文本与控件对比度均满足 WCAG AA (>= 4.5:1)', () => {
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
      for (const [fgKey, bgKey] of [
        ['--text-primary', '--bg-primary'],
        ['--text-secondary', '--bg-primary'],
        ['--text-muted', '--bg-primary'],
        ['--reader-text', '--reader-bg'],
        ['--text-accent', '--bg-primary'],
        ['--text-accent', '--bg-sidebar']
      ]) {
        const fg = vars[fgKey];
        const bg = vars[bgKey];
        assert.ok(parseHexColor(fg), `${themeName} ${fgKey} 应为 6 位 Hex`);
        assert.ok(parseHexColor(bg), `${themeName} ${bgKey} 应为 6 位 Hex`);
        const ratio = contrastRatio(fg, bg);
        assert.ok(ratio >= 4.5, `${themeName} ${fgKey}(${fg}) vs ${bgKey}(${bg}) = ${ratio.toFixed(2)}:1`);
      }
      assert.ok(contrastRatio('#ffffff', vars['--accent-btn-bg']) >= 4.5, `${themeName} white on --accent-btn-bg`);
      const tocBg = mixHex(vars['--text-accent'], vars['--bg-sidebar'], alphaByTheme[themeName]);
      assert.ok(contrastRatio(vars['--text-accent'], tocBg) >= 4.5, `${themeName} --text-accent on --toc-active-bg`);
    }
  });

  test.it('从 home.css / popup.html / reader.css 真实提取色值检验标注徽章、Popup 与 Welcome 页满足 WCAG AA', () => {
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    for (const themeName of ['light', 'dark']) {
      const vars = extractThemeBlock(homeCss, themeName);
      assert.ok(contrastRatio(vars['--text-secondary'], vars['--panel-bg']) >= 4.5, `home ${themeName} --text-secondary`);
      assert.ok(contrastRatio(vars['--accent-color'], vars['--panel-bg']) >= 4.5, `home ${themeName} --accent-color`);
      assert.ok(contrastRatio(vars['--text-secondary'], vars['--hover-bg']) >= 4.5, `home ${themeName} .annotation-note`);
    }

    const badgeSelectors = [
      '.badge-yellow', '.badge-green', '.badge-blue', '.badge-red', '.badge-note',
      '[data-theme="dark"] .badge-yellow', '[data-theme="dark"] .badge-green',
      '[data-theme="dark"] .badge-blue', '[data-theme="dark"] .badge-red',
      '[data-theme="dark"] .badge-note', '[data-theme="dark"] .annotation-evicted-badge'
    ];
    for (const sel of badgeSelectors) {
      const decls = extractRuleDecls(homeCss, sel);
      assert.ok(parseHexColor(decls.color) && parseHexColor(decls.background), `${sel} 缺少真实 color/background`);
      const ratio = contrastRatio(decls.color, decls.background);
      assert.ok(ratio >= 4.5, `${sel} (${decls.color} on ${decls.background}) = ${ratio.toFixed(2)}:1`);
    }

    // 真实提取 popup.html 内联 <style> 中的背景与文字色值
    const popupHtml = fs.readFileSync('src/popup/popup.html', 'utf8');
    const popupCss = /<style>([\s\S]*?)<\/style>/i.exec(popupHtml)?.[1] || '';
    const popupBodyBg = extractRuleDecls(popupCss, 'body').background || '';
    const bgHexMatches = popupBodyBg.match(/#[0-9a-fA-F]{6}/g) || [];
    assert.ok(bgHexMatches.length >= 2, 'popup body 应声明真实背景色');
    const popupBrightestStop = bgHexMatches[bgHexMatches.length - 1];

    for (const sel of ['.recent-item-date', '.empty-state', '.recent-item-progress']) {
      const decls = extractRuleDecls(popupCss, sel);
      assert.ok(parseHexColor(decls.color), `popup ${sel} 缺少 color`);
      const ratio = contrastRatio(decls.color, popupBrightestStop);
      assert.ok(ratio >= 4.5, `popup ${sel}(${decls.color}) on ${popupBrightestStop} = ${ratio.toFixed(2)}:1`);
    }
    const popEvicted = extractRuleDecls(popupCss, '.recent-item-evicted');
    assert.ok(contrastRatio(popEvicted.color, popEvicted.background) >= 4.5);

    // 真实提取 reader.css .welcome-screen 背景与 .welcome-hint 前景
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    const welcomeBg = extractRuleDecls(readerCss, '.welcome-screen').background || '';
    const welcomeStops = welcomeBg.match(/#[0-9a-fA-F]{6}/g) || [];
    const welcomeHintColor = extractRuleDecls(readerCss, '.welcome-hint').color;
    assert.ok(welcomeStops.length >= 1 && parseHexColor(welcomeHintColor));
    assert.ok(contrastRatio(welcomeHintColor, welcomeStops[welcomeStops.length - 1]) >= 4.5);
  });

  test.it('dialog.annotation-popup 不覆写 reader.css 宽高约束，且顶栏窄屏不溢出', () => {
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');

    assert.equal(themesCss.includes('dialog.annotation-popup'), false, 'reader 专用 dialog.annotation-popup 不应混入共享 themes.css');
    const imgOverlayAndPopupCombined = /dialog\.image-viewer-overlay[\s\S]*?dialog\.annotation-popup\s*\{[^}]*max-width:\s*none/.test(readerCss);
    assert.equal(imgOverlayAndPopupCombined, false, 'reader.css 不得对 dialog.annotation-popup 设置 max-width: none');
    assert.match(readerCss, /dialog\.annotation-popup\s*\{[^}]*margin:\s*0/s, 'reader.css 应显式清除 dialog 默认 auto margin');

    assert.match(readerCss, /\.toolbar-left\s*(?:,\s*\.toolbar-right)?\s*\{[^}]*min-width:\s*0/s, '.toolbar-left 需允许 flex 子项收缩以启用省略号截断');
    assert.match(readerCss, /\.toolbar-right\s*\{[^}]*flex-shrink:\s*0/s, '.toolbar-right 按钮组应禁止被标题挤出视口');
    assert.match(readerCss, /\.toolbar-btn\s*\{[^}]*flex-shrink:\s*0/s, '.toolbar-btn 应设 flex-shrink: 0');
  });
});
