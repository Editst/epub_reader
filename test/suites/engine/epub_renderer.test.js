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
    assert.ok(src.includes("script, base, meta[http-equiv=\"refresh\" i], object, embed, iframe"));
    assert.ok(src.includes("'search-hit'"));
    assert.ok(src.includes("'hl-yellow'"));
    assert.ok(src.includes("'hl-note'"));
    assert.ok(src.includes('caretRangeFromPoint'));
    assert.ok(src.includes('comparePoint'));
  });

  test.it('滚动模式跳转重置 currentSpineIndex 与 scrollTop 并转发 fragment；图片查看器显式覆盖 dialog 默认尺寸以全屏居中', () => {
    const rendererSrc = fs.readFileSync(path.resolve('src/engine/epub-renderer.js'), 'utf8');
    assert.ok(rendererSrc.includes('function _applyChapterTarget('));
    assert.ok(rendererSrc.includes('_ensureScrolledWindow(s, offset, fragment, searchSpec, ratio)'));
    assert.ok(rendererSrc.includes('currentSpineIndex = centerSpine'));
    assert.ok(rendererSrc.includes('stage.scrollTop = 0'));
    assert.ok(rendererSrc.includes('unresolved display target:'));

    const cssSrc = fs.readFileSync(path.resolve('src/reader/reader.css'), 'utf8');
    const blockMatch = cssSrc.match(/\.image-viewer-overlay\s*\{[\s\S]*?\}/);
    assert.ok(blockMatch, 'reader.css 应包含 .image-viewer-overlay 规则');
    const block = blockMatch[0];
    assert.ok(block.includes('width: 100vw'));
    assert.ok(block.includes('height: 100vh'));
    assert.ok(block.includes('max-width: none'));
    assert.ok(block.includes('max-height: none'));
    assert.ok(block.includes('border: none'));
    assert.ok(cssSrc.includes('.image-viewer-overlay::backdrop'));
  });
});
