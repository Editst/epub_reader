'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

function parseColor(raw) {
  const s = String(raw || '').trim();
  const hex = s.replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      1
    ];
  }
  const rgba = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(s);
  if (rgba) {
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
  }
  return null;
}

function compositeOver(fg, bg) {
  const a = fg[3] ?? 1;
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
    1
  ];
}

function mixSrgb(c1, w1Pct, c2, w2Pct = 100 - w1Pct) {
  const t1 = w1Pct / (w1Pct + w2Pct);
  const t2 = w2Pct / (w1Pct + w2Pct);
  return [
    Math.round(c1[0] * t1 + c2[0] * t2),
    Math.round(c1[1] * t1 + c2[1] * t2),
    Math.round(c1[2] * t1 + c2[2] * t2),
    1
  ];
}

function relLuminance([r, g, b]) {
  const [rl, gl, bl] = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatioRgb(rgbA, rgbB) {
  assert.ok(rgbA && rgbB, `Invalid RGB colors: ${rgbA}, ${rgbB}`);
  const l1 = relLuminance(rgbA);
  const l2 = relLuminance(rgbB);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function contrastRatio(colorA, colorB) {
  return contrastRatioRgb(parseColor(colorA), parseColor(colorB));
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

  test.it('组件级 WCAG AA 对比度：popup.css / home.css (color-mix 徽章与 evicted) / reader.css (.welcome-screen)', () => {
    const themes = extractThemeBlocks(fs.readFileSync('src/styles/themes.css', 'utf8'));
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    const popupCss = fs.readFileSync('src/popup/popup.css', 'utf8');
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');

    // 1. popup.css: .recent-item-evicted 与次级文本（light/dark）
    assert.match(popupCss, /\.recent-item-evicted[\s\S]*?background:\s*var\(--badge-danger-bg\)/);
    assert.match(popupCss, /\.recent-item-evicted[\s\S]*?color:\s*var\(--badge-danger-text\)/);
    for (const name of ['light', 'dark']) {
      const t = themes[name];
      const badgeRatio = contrastRatio(t['--badge-danger-text'], t['--badge-danger-bg']);
      assert.ok(badgeRatio >= 4.5, `popup .recent-item-evicted (${name}) contrast=${badgeRatio.toFixed(2)} < 4.5`);
      const secRatio = contrastRatio(t['--text-secondary'], t['--bg-primary']);
      assert.ok(secRatio >= 4.5, `popup .recent-item-date (${name}) contrast=${secRatio.toFixed(2)} < 4.5`);
    }

    // 2. home.css: color-mix 标注徽章（5 色 × 明暗主题）与 .book-badge.evicted-badge
    const tintMatches = Array.from(homeCss.matchAll(/\.(badge-(?:yellow|note|green|blue|red))\s*\{\s*--badge-tint:\s*(#[0-9a-f]{6})\s*;/gi));
    assert.equal(tintMatches.length, 5, 'home.css 应定义 5 种 --badge-tint 标注徽章色');
    const mixMatch = homeCss.match(/background:\s*color-mix\(in srgb,\s*var\(--badge-tint[^)]*\)\s*(\d+)%,\s*var\(--bg-sidebar\)\)/i);
    assert.ok(mixMatch, 'home.css .annotation-type-badge 应使用 color-mix 混色背景');
    const tintPct = Number(mixMatch[1]);
    for (const name of ['light', 'dark']) {
      const t = themes[name];
      const sidebarRgb = parseColor(t['--bg-sidebar']);
      const textRgb = parseColor(t['--text-primary']);
      for (const [, cls, tintHex] of tintMatches) {
        const bgRgb = mixSrgb(parseColor(tintHex), tintPct, sidebarRgb);
        const ratio = contrastRatioRgb(textRgb, bgRgb);
        assert.ok(ratio >= 4.5, `home .${cls} (${name}) contrast=${ratio.toFixed(2)} < 4.5`);
      }
    }

    const evictedMatch = homeCss.match(/\.book-badge\.evicted-badge\s*\{([^}]+)\}/);
    assert.ok(evictedMatch, 'home.css 缺少 .book-badge.evicted-badge');
    const evBg = evictedMatch[1].match(/background:\s*([^;]+);/)?.[1];
    const evFg = evictedMatch[1].match(/color:\s*([^;]+);/)?.[1];
    for (const name of ['light', 'dark']) {
      const bgComp = compositeOver(parseColor(evBg), parseColor(themes[name]['--bg-secondary']));
      const ratio = contrastRatioRgb(parseColor(evFg), bgComp);
      assert.ok(ratio >= 4.5, `home .evicted-badge (${name}) contrast=${ratio.toFixed(2)} < 4.5`);
    }

    // 3. reader.css: .welcome-screen 副标题与提示文字在深色渐变底上 >= 4.5:1
    const welcomeSubColor = readerCss.match(/\.welcome-subtitle\s*\{[^}]*color:\s*(#[0-9a-f]{6})/i)?.[1];
    const welcomeHintColor = readerCss.match(/\.welcome-hint\s*\{[^}]*color:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(welcomeSubColor && welcomeHintColor, 'reader.css 应定义 .welcome-subtitle 与 .welcome-hint 颜色');
    for (const stop of ['#1a1a2e', '#16213e', '#0f3460']) {
      assert.ok(contrastRatio(welcomeSubColor, stop) >= 4.5, `.welcome-subtitle(${welcomeSubColor}) on ${stop} < 4.5`);
      assert.ok(contrastRatio(welcomeHintColor, stop) >= 4.5, `.welcome-hint(${welcomeHintColor}) on ${stop} < 4.5`);
    }
  });

  test.it('三入口统一复用 ../styles/themes.css 且抽屉与浮窗共享基类并使用 GPU transform 动画', () => {
    for (const htmlFile of ['src/home/home.html', 'src/popup/popup.html', 'src/reader/reader.html']) {
      const html = fs.readFileSync(htmlFile, 'utf8');
      assert.ok(html.includes('../styles/themes.css'), `${htmlFile} 必须引入 ../styles/themes.css`);
    }
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    assert.ok(!homeCss.includes('#0f172a') && !/\.badge-yellow\s*\{\s*background:\s*#fef3c7/i.test(homeCss), 'home.css 不得保留割裂双套色板或硬编码 badge 色值');

    const readerHtml = fs.readFileSync('src/reader/reader.html', 'utf8');
    assert.ok(readerHtml.includes('drawer-panel-right') && readerHtml.includes('floating-popover'), 'reader.html 应复用共享抽屉与浮窗基类');

    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    assert.ok(readerCss.includes('transform: translateX(-100%)'), 'reader.css .sidebar 应使用 GPU transform: translateX');
    assert.ok(readerCss.includes('transform: translateX(100%)'), 'reader.css 右侧抽屉应使用 GPU transform: translateX');
    assert.match(readerCss, /\.drawer-panel-right[\s\S]*?transform:\s*translateX\(100%\)/);
    assert.match(readerCss, /\.floating-popover[\s\S]*?position:\s*fixed;/);

    // v3.10.0 回归：home.css 零未定义变量，themes.css 声明 color-scheme，reader.css 下拉 option 配色
    assert.equal(/var\(--(?:panel-bg|hover-bg|accent-color)\)/.test(homeCss), false, 'home.css 不得引用未定义的 CSS 变量');
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    assert.match(themesCss, /\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark;/);
    assert.match(themesCss, /\[data-theme="sepia"\]\s*\{[^}]*color-scheme:\s*light;/);
    assert.ok(readerCss.includes('.settings-select option'), 'reader.css 应定义 .settings-select option 颜色');
  });

  test.it('T18: 双向零闪暗色媒体查询、全站 :focus-visible / :focus-within、窄屏折行与 CSS 瘦身门禁', () => {
    const themesCss = fs.readFileSync('src/styles/themes.css', 'utf8');
    const homeCss = fs.readFileSync('src/home/home.css', 'utf8');
    const popupCss = fs.readFileSync('src/popup/popup.css', 'utf8');
    const readerCss = fs.readFileSync('src/reader/reader.css', 'utf8');
    const homeHtml = fs.readFileSync('src/home/home.html', 'utf8');
    const popupHtml = fs.readFileSync('src/popup/popup.html', 'utf8');

    // 1. 双向零闪：html 不静态写死 data-theme，themes.css 提供 prefers-color-scheme: dark 兜底
    assert.equal(/<html[^>]*\bdata-theme=/.test(popupHtml), false, 'popup.html 不得硬编码 data-theme');
    assert.equal(/<html[^>]*\bdata-theme=/.test(homeHtml), false, 'home.html 不得硬编码 data-theme');
    assert.match(
      themesCss,
      /@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)\s*\{[\s\S]*?:root:not\(\[data-theme\]\)[\s\S]*?color-scheme:\s*dark;/,
      'themes.css 必须提供 prefers-color-scheme: dark 零闪兜底块'
    );

    // 2. 全站 :focus-visible 焦点环 + 滑块不得有 outline: none + overflow:hidden 内控件 outline-offset: -2px
    assert.match(themesCss, /:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--text-accent\)/, 'themes.css 必须提供全局 :focus-visible 焦点环');
    assert.match(themesCss, /outline-offset:\s*-2px/, 'themes.css 应为 overflow:hidden 场景提供 outline-offset: -2px');
    assert.equal(/\.settings-slider\s*\{[^}]*outline:\s*none/i.test(readerCss), false, 'reader.css .settings-slider 不得含 outline: none');
    assert.equal(/\.progress-slider\s*\{[^}]*outline:\s*none/i.test(readerCss), false, 'reader.css .progress-slider 不得含 outline: none');
    assert.equal(/\.settings-slider\s*,\s*\.progress-slider\s*\{[^}]*outline:\s*none/i.test(readerCss), false, '合并后的滑块规则不得含 outline: none');

    // 3. 删除按钮键盘 :focus-within 可见 + 窄屏 .shelf-toolbar 折行
    assert.match(homeCss, /\.book-card:focus-within\s+\.book-delete/, 'home.css 删除按钮必须支持 :focus-within 键盘可见');
    assert.match(popupCss, /\.recent-item:focus-within\s+\.recent-item-remove/, 'popup.css 删除按钮必须支持 :focus-within 键盘可见');
    assert.match(homeCss, /@media\s*\(\s*max-width:\s*760px\s*\)[\s\S]*?\.shelf-toolbar[\s\S]*?flex-wrap:\s*wrap/, 'home.css 窄屏必须折行 .shelf-toolbar');

    // 4. --color-danger token、清理死类、收敛 transition: all
    assert.match(themesCss, /--color-danger\s*:/, 'themes.css 应定义 --color-danger token');
    assert.match(homeCss, /var\(--color-danger\)/, 'home.css 应使用 var(--color-danger)');
    assert.equal(/body\.image-viewer-open/.test(readerCss), false, 'reader.css 应清理死类 body.image-viewer-open');
    assert.equal(/\.bookmark-title\b/.test(readerCss), false, 'reader.css 不得存在死类 .bookmark-title');
    assert.equal(/transition:\s*all\b/i.test(readerCss), false, 'reader.css 不得保留 transition: all');
    assert.equal(/transition:\s*all\b/i.test(homeCss), false, 'home.css 不得保留 transition: all');
    assert.equal(/transition:\s*all\b/i.test(popupCss), false, 'popup.css 不得保留 transition: all');
  });
});
