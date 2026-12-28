/**
 * test/suites/system/sys_manifest.test.js
 * Manifest 版本、最小权限、CSP 与声明资产存在性检查。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test.describe('Manifest 配置检查', () => {
  test.it('manifest 版本升级到 3.10.0 且声明 minimum_chrome_version 为 120 与最小权限集', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join('src', 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.version, '3.10.0');
    assert.strictEqual(manifest.minimum_chrome_version, '120');
    assert.deepStrictEqual(manifest.permissions, ['unlimitedStorage']);
  });

  test.it('P-6: manifest CSP 已配置严格 object-src/base-uri/form-action/style-src/connect-src，且不再放行外部字体', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join('src', 'manifest.json'), 'utf8'));
    const csp = manifest.content_security_policy?.extension_pages || '';
    assert.ok(csp.includes("default-src 'self'"), '应声明 default-src 兜底限制');
    assert.ok(csp.includes("object-src 'none'"), 'object-src 应收紧为 none');
    assert.ok(csp.includes("base-uri 'self'"), '应声明 base-uri 限制');
    assert.ok(csp.includes("form-action 'none'"), '应声明 form-action 限制');
    assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"), 'style-src 应仅允许本地与内联样式');
    assert.ok(!csp.includes('fonts.googleapis.com'), 'style-src 不应再放行 Google Fonts');
    assert.ok(!csp.includes('fonts.gstatic.com'), 'font-src 不应再放行 Google Fonts');
    assert.ok(csp.includes("media-src 'self' blob:"), 'manifest 应配置 media-src 限制');
    assert.ok(csp.includes("connect-src 'self' blob:"), 'manifest 应配置 connect-src 限制');
  });

  test.it('无后台职责且不向网页暴露扩展内部资源', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join('src', 'manifest.json'), 'utf8'));
    assert.equal(manifest.background, undefined);
    assert.equal(manifest.web_accessible_resources, undefined);
  });

  test.it('manifest 声明的 default_popup 与图标资产在 src/ 下真实存在', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join('src', 'manifest.json'), 'utf8'));
    assert.ok(manifest.action?.default_popup, '必须声明 action.default_popup');
    assert.equal(
      fs.existsSync(path.join('src', manifest.action.default_popup)),
      true,
      `popup 入口不存在: ${manifest.action.default_popup}`
    );

    for (const size of ['16', '48', '128']) {
      const iconPath = manifest.icons?.[size];
      const actionIconPath = manifest.action?.default_icon?.[size];
      assert.ok(iconPath, `icons[${size}] 缺失`);
      assert.ok(actionIconPath, `action.default_icon[${size}] 缺失`);
      assert.equal(fs.existsSync(path.join('src', iconPath)), true, `图标文件不存在: ${iconPath}`);
      assert.equal(fs.existsSync(path.join('src', actionIconPath)), true, `action 图标文件不存在: ${actionIconPath}`);
    }
  });
});
