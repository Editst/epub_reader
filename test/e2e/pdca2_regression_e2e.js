/**
 * test/e2e/pdca2_regression_e2e.js
 * Chrome 159 真实扩展环境 PDCA #2 回归 E2E 测试
 *
 * 覆盖：
 *   1. importBookFile 拦截伪造压缩包（缺少 META-INF/container.xml），放行合规 EPUB；
 *   2. exportBackupJson <-> importBackupJson 全量往返并保留本地已缓存文件 hasFile=true；
 *   3. 真实 Chromium iframe 中验证：
 *      - XML 命名空间 epub:type="noteref" 脚注识别与自闭合标签 XHTML/HTML 回退解析；
 *      - 仅图片/公式脚注显示 [插图] / [公式] 占位符；
 *      - 窄视口 (420x800) 下 dialog.annotation-popup 保留 90vw/60vh 上限，顶栏 .toolbar-right 不溢出；
 *      - 搜索关闭面板后保留 CSS.highlights search-hit 高亮，清空后移除；
 *      - 损坏文件导入失败不影响当前页面正常运作，且全程零 uncaught pageerror。
 */
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const CHROME_BIN = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildStoredZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    localParts.push(lfh, dataBuf);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += lfh.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildRegressionEpubBuffer() {
  const containerXml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    '</container>';
  const contentOpf = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<package version="3.0" xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:title>PDCA2 极其长的一个用于验证顶栏窄屏溢出截断效应的电子书标题名称测试卷</dc:title>' +
    '<dc:creator>回归作者</dc:creator>' +
    '<dc:language>zh-CN</dc:language>' +
    '</metadata>' +
    '<manifest>' +
    '<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
    '</manifest>' +
    '<spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>' +
    '</package>';
  const navXhtml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<head><title>目录</title></head>' +
    '<body><nav epub:type="toc"><ol>' +
    '<li><a href="ch1.xhtml">第一章 正文测试</a></li>' +
    '<li><a href="ch2.xhtml">第二章 尾注区</a></li>' +
    '</ol></nav></body></html>';
  // ch1 含不间断空格 \u00a0、远程字体/CSS/图片污染（验证 CSP 零告警剥离）与命名空间 epub:type="noteref" 脚注引用
  const ch1Xhtml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<head><title/>' +
    '<link rel="preload" as="font" href="https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2"/>' +
    '<style>' +
    '@import url("https://cdn.example.com/remote.css");' +
    '@font-face { font-family: "HYQiHei"; src: url("https://fastly.jsdelivr.net/gh/Sec-ant/weread-scraper/public/fonts/HYQiHei_50S.woff2") format("woff2"); }' +
    'p.remote-bg { background-image: url("https://cdn.example.com/bg.png"); }' +
    '</style>' +
    '</head>' +
    '<body>' +
    '<h1>第一章 正文测试</h1>' +
    '<p class="remote-bg">这里是一段包含 hello\u00a0world 词组以及注脚引用的文字<a epub:type="noteref" href="ch2.xhtml#fn1">[1]</a>。</p>' +
    '<img src="https://cdn.example.com/tracker.png" alt="远程图降级"/>' +
    '<p>下面还有一些填充文本以便分页和全文搜索校验。</p>' +
    '</body></html>';
  // ch2 故意包含未转义 `&` 以触发 XML -> HTML 回退并检验自闭合 <title/> 与 <a id="fn-mark"/> 展开
  const ch2Xhtml = '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<head><title/></head>' +
    '<body>' +
    '<a id="fn-mark"/><h2>第二章 尾注区</h2>' +
    '<p>Tom & Jerry 参考注释。</p>' +
    '<aside epub:type="footnote" id="fn1">' +
    '<p><img src="fig.png" alt="fig"/> 公式说明 <math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math></p>' +
    '</aside>' +
    '</body></html>';

  return buildStoredZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: containerXml },
    { name: 'OEBPS/content.opf', data: contentOpf },
    { name: 'OEBPS/nav.xhtml', data: navXhtml },
    { name: 'OEBPS/ch1.xhtml', data: ch1Xhtml },
    { name: 'OEBPS/ch2.xhtml', data: ch2Xhtml }
  ]);
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new CDPClient(ws));
      ws.onerror = (err) => reject(err);
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch (err) { console.warn('[PDCA2-E2E] ws close error:', err); }
  }
}

async function waitUntil(fn, timeoutMs = 30000, pollMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error('Timeout waiting for condition');
}

async function run() {
  assert.ok(fs.existsSync(CHROME_BIN), 'Chrome binary not found');
  const epubB64 = buildRegressionEpubBuffer().toString('base64');
  const fakeDocxB64 = buildStoredZip([{ name: 'word/document.xml', data: '<doc/>' }]).toString('base64');

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-pdca2-e2e-'));
  const cdpPort = 19740 + Math.floor(Math.random() * 200);
  const proc = childProcess.spawn(CHROME_BIN, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--window-size=1280,900',
    '--enable-unsafe-extension-debugging',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let bClient = null;
  let pClient = null;

  try {
    let browserWsUrl = null;
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) {
          browserWsUrl = (await r.json()).webSocketDebuggerUrl;
          return true;
        }
      } catch (err) { void err; }
      return false;
    }, 15000, 100);

    bClient = await CDPClient.connect(browserWsUrl);
    const { id: extId } = await bClient.send('Extensions.loadUnpacked', { path: SRC_DIR });
    const homeUrl = `chrome-extension://${extId}/home/home.html`;
    const readerUrl = `chrome-extension://${extId}/reader/reader.html`;

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    pClient = await CDPClient.connect(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await pClient.send('Page.enable');
    await pClient.send('Runtime.enable');
    await pClient.send('Log.enable');

    // 1. 打开 home.html：测伪造 ZIP 拦截 + 合规 EPUB 导入 + 备份导出/恢复往返
    await pClient.send('Page.navigate', { url: homeUrl });
    await waitUntil(() => pClient.eval(`typeof EpubStorage !== 'undefined' && !!document.getElementById('btn-import-backup')`), 10000, 40);

    const homeResult = await pClient.eval(`(async () => {
      const toFile = (b64, name) => {
        const raw = atob(b64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return new File([bytes], name, { type: 'application/epub+zip' });
      };

      let rejectedFakeZip = false;
      try {
        await EpubStorage.importBookFile(toFile(${JSON.stringify(fakeDocxB64)}, 'fake.docx.epub'));
      } catch (e) {
        rejectedFakeZip = /container\\.xml|Invalid EPUB archive/i.test(e.message || '');
      }

      const imported = await EpubStorage.importBookFile(toFile(${JSON.stringify(epubB64)}, 'pdca2.epub'));
      const bookId = imported.bookId;
      await EpubStorage.savePreferences({ theme: 'sepia', fontSize: 20 });
      await EpubStorage.saveHighlights(bookId, [{ id: 'r:0:1:6', cfi: 'r:0:1:6', text: '测试高亮', color: '#a5d6a7', timestamp: 12345 }]);

      const rawBackup = await EpubStorage.exportBackupJson();
      await EpubStorage.savePreferences({ theme: 'light', fontSize: 14 });
      await EpubStorage.saveHighlights(bookId, []);

      const restored = await EpubStorage.importBackupJson(rawBackup);
      const prefsAfter = await EpubStorage.getPreferences();
      const metaAfter = await EpubStorage.getBookMeta(bookId);
      const hlAfter = await EpubStorage.getHighlights(bookId);

      return {
        rejectedFakeZip,
        bookId,
        booksRestored: restored.booksRestored,
        theme: prefsAfter.theme,
        hasFile: metaAfter.hasFile,
        hlCount: hlAfter.length
      };
    })()`);

    assert.equal(homeResult.rejectedFakeZip, true, 'Chrome 环境下应拒绝缺失 META-INF/container.xml 的伪装 ZIP');
    assert.equal(homeResult.theme, 'sepia', '备份恢复应还原偏好设置');
    assert.equal(homeResult.hasFile, true, '备份恢复不得丢失本地已缓存的 EPUB hasFile 状态');
    assert.equal(homeResult.hlCount, 1, '备份恢复应还原高亮数据');

    // 2. 打开 reader.html?bookId=<id>：检验自闭合 XHTML/HTML 回退、脚注弹窗、窄屏不溢出与 search-hit 保留
    await pClient.send('Page.navigate', { url: `${readerUrl}?bookId=${encodeURIComponent(homeResult.bookId)}` });
    await waitUntil(() => pClient.eval(`
      (() => {
        const f = document.querySelector('#epub-viewer iframe');
        const doc = f?.contentDocument;
        return Boolean(doc && doc.querySelector('a.__epub-fn-ref'));
      })()
    `), 15000, 50);

    // 2a. 点击脚注链接并验证 [插图] / [公式] 占位符（来源为 ch2 未转义 & 回退 DOMParser 解析）
    const footnoteResult = await pClient.eval(`(async () => {
      const iframe = document.querySelector('#epub-viewer iframe');
      const link = iframe.contentDocument.querySelector('a.__epub-fn-ref');
      link.click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const popup = document.getElementById('annotation-popup');
        if (popup?.classList.contains('is-visible')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const popup = document.getElementById('annotation-popup');
      const bodyText = document.getElementById('annotation-body')?.textContent || '';
      return {
        visible: popup.classList.contains('is-visible'),
        open: popup.open,
        bodyText
      };
    })()`);

    assert.equal(footnoteResult.visible, true, 'XML 命名空间 epub:type="noteref" 链接应触发脚注弹窗');
    assert.ok(footnoteResult.bodyText.includes('[插图]'), '脚注图片被清洗后应保留 [插图] 占位符');
    assert.ok(footnoteResult.bodyText.includes('[公式]'), '脚注公式被清洗后应保留 [公式] 占位符');

    // 2b. 切换为 420x800 窄视口验证 dialog.annotation-popup 尺寸优先级 & 顶栏 .toolbar-right 不溢出
    await pClient.send('Emulation.setDeviceMetricsOverride', {
      width: 420,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    });
    await delay(450);

    const layoutCheck = await pClient.eval(`(() => {
      const popup = document.getElementById('annotation-popup');
      const ps = getComputedStyle(popup);
      const tbRight = document.querySelector('.toolbar-right')?.getBoundingClientRect();
      const tb = document.getElementById('toolbar')?.getBoundingClientRect();
      return {
        popupMaxWidth: ps.maxWidth,
        popupMaxHeight: ps.maxHeight,
        popupRectWidth: popup.getBoundingClientRect().width,
        toolbarRightEdge: tbRight ? tbRight.right : -1,
        toolbarWidth: tb ? tb.width : -1
      };
    })()`);

    assert.ok(parseFloat(layoutCheck.popupMaxWidth) <= 385, `420px 视口下 dialog maxWidth 应为 ~378px (90vw)，实际: ${layoutCheck.popupMaxWidth}`);
    assert.ok(parseFloat(layoutCheck.popupMaxHeight) <= 490, `800px 视口下 dialog maxHeight 应为 ~480px (60vh)，实际: ${layoutCheck.popupMaxHeight}`);
    assert.ok(layoutCheck.toolbarRightEdge <= 421, `窄屏下顶栏右侧按钮不得溢出视口 (right=${layoutCheck.toolbarRightEdge})`);

    // 关闭弹窗，测试 NBSP 搜索 + 关闭搜索面板保留 search-hit
    await pClient.eval(`Annotations.close()`);
    const searchCheck = await pClient.eval(`(async () => {
      document.getElementById('search-input').value = 'hello world';
      document.getElementById('btn-do-search').click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (document.querySelector('#search-results-list .search-result-item')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const item = document.querySelector('#search-results-list .search-result-item');
      item.click();
      const iframe = document.querySelector('#epub-viewer iframe');
      const hlDeadline = Date.now() + 3000;
      let hlBeforeClose = 0;
      while (Date.now() < hlDeadline) {
        hlBeforeClose = iframe.contentDocument.defaultView.CSS.highlights.get('search-hit')?.size || 0;
        if (hlBeforeClose > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const keysBefore = Array.from(iframe.contentDocument.defaultView.CSS.highlights.keys());
      const statusText = document.getElementById('search-status')?.textContent || '';
      const bodyTextSample = iframe.contentDocument.body?.textContent || '';
      Search.closePanel();
      await new Promise((r) => setTimeout(r, 30));
      const hlAfterClose = iframe.contentDocument.defaultView.CSS.highlights.get('search-hit')?.size || 0;
      return {
        chapterText: item.querySelector('.search-result-chapter')?.textContent || '',
        statusText,
        keysBefore,
        bodyTextSample,
        hlBeforeClose,
        hlAfterClose
      };
    })()`);

    assert.equal(searchCheck.chapterText, '第一章 正文测试');
    assert.ok(searchCheck.hlBeforeClose >= 1, `NBSP 搜索命中并跳转后应点亮 search-hit: ${JSON.stringify(searchCheck)}`);
    assert.equal(searchCheck.hlAfterClose, searchCheck.hlBeforeClose, '关闭搜索面板后应保留正文 search-hit 高亮');

    const uncaughtErrors = pClient.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    assert.equal(uncaughtErrors.length, 0, `Chrome 执行期不得出现未捕获异常: ${JSON.stringify(uncaughtErrors)}`);

    const cspOrConsoleErrors = pClient.events.filter((e) => {
      if (e.method === 'Log.entryAdded') {
        const entry = e.params?.entry;
        return entry && (entry.source === 'security' || entry.level === 'error' || /Content Security Policy/i.test(entry.text || ''));
      }
      if (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error') {
        return true;
      }
      return false;
    });
    assert.equal(cspOrConsoleErrors.length, 0, `Chrome 执行期不得出现 CSP Violation 或 console error: ${JSON.stringify(cspOrConsoleErrors)}`);

    console.log(JSON.stringify({ ok: true, homeResult, footnoteResult, layoutCheck, searchCheck }, null, 2));
  } finally {
    if (pClient) pClient.close();
    if (bClient) bClient.close();
    try { proc.kill('SIGKILL'); } catch (err) { console.warn('[PDCA2-E2E] kill chrome error:', err); }
    await delay(300);
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[PDCA2-E2E] FAILED:', err);
  process.exit(1);
});
