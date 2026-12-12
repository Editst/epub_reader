'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test.describe('EpubRenderer 沙箱与样式静态/结构契约', () => {
  test.it('强制使用 sandbox="allow-same-origin" 且严禁 allow-scripts', () => {
    const src = fs.readFileSync(path.resolve('src/engine/epub-renderer.js'), 'utf8');
    const sandboxMatches = Array.from(src.matchAll(/setAttribute\(\s*['"]sandbox['"]\s*,\s*['"]([^'"]*)['"]\s*\)/g));
    assert.equal(sandboxMatches.length, 1);
    assert.equal(sandboxMatches[0][1], 'allow-same-origin');
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.ok(!codeOnly.includes('allow-scripts'));
  });

  test.it('通过 iframe.contentWindow.CSSStyleSheet 与 Highlight 构造，避免 NotAllowedError', () => {
    const src = fs.readFileSync(path.resolve('src/engine/epub-renderer.js'), 'utf8');
    assert.ok(src.includes('new win.CSSStyleSheet()'));
    assert.ok(src.includes('new win.Highlight()'));
    assert.ok(src.includes('@layer epub-author'));
    assert.ok(src.includes('@scope (.epub-chapter[data-spine-index='));
  });

  test.it('分级清洗剥离危险标签/属性/javascript URI 并支持 6 桶 CSS.highlights', () => {
    const src = fs.readFileSync(path.resolve('src/engine/epub-renderer.js'), 'utf8');
    assert.ok(src.includes("script, base, meta[http-equiv=\"refresh\"], object, embed, iframe"));
    assert.ok(src.includes("'search-hit'"));
    assert.ok(src.includes("'hl-yellow'"));
    assert.ok(src.includes("'hl-note'"));
    assert.ok(src.includes('caretRangeFromPoint'));
    assert.ok(src.includes('comparePoint'));
  });
});
