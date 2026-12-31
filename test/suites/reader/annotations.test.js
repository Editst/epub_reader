'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createMockDocument, loadIsolatedWindowExport, flushAsync } = require('../../helpers/browser_env');
const { createMockRenderer } = require('../../helpers/reader_mocks');

function createAnnotationsHarness(overrides = {}) {
  const { document } = createMockDocument([
    'annotation-popup', 'annotation-body', 'annotation-title', 'annotation-close'
  ]);
  const popup = document.getElementById('annotation-popup');
  popup.open = false;
  popup.showModal = () => { popup.open = true; };
  popup.close = () => { popup.open = false; };

  const Annotations = loadIsolatedWindowExport('src/reader/annotations.js', 'Annotations', {
    document,
    Utils: global.Utils,
    EpubSanitizer: global.EpubSanitizer,
    ...overrides
  });
  return { Annotations, document, popup };
}

test.describe('Annotations 注释与脚注模块', () => {
  test.it('init/mount/unmount 生命周期幂等、不再订阅 chapter-rendered 且通过原生 <dialog> cancel 关闭弹窗', () => {
    const { Annotations, document } = createAnnotationsHarness();
    const count = (el, type) => (el.listeners.get(type) || []).length;

    Annotations.init();
    Annotations.init();
    assert.equal(count(document.getElementById('annotation-close'), 'click'), 1);
    assert.equal(count(document.getElementById('annotation-popup'), 'click'), 1);
    assert.equal(count(document.getElementById('annotation-popup'), 'cancel'), 1);

    let onCalls = 0;
    const r1 = { on: () => { onCalls++; return () => {}; } };
    const r2 = createMockRenderer();
    Annotations.mount({ book: { spine: [] }, renderer: r1 });
    Annotations.mount({ book: { spine: [] }, renderer: r2 });
    assert.equal(onCalls, 0, 'mount 不再注册冗余 chapter-rendered 钩子');

    Annotations.unmount();
    Annotations.mount({ book: { spine: [] }, renderer: r2 });
    const popup = document.getElementById('annotation-popup');
    popup.classList.add('is-visible');
    popup.open = true;
    // 不再重复绑 document Escape 监听（防止先于 ReaderUi 关闭导致穿透关闭底层面板）
    document.dispatchEvent('keydown', { key: 'Escape' });
    assert.equal(popup.classList.contains('is-visible'), true);
    let prevented = false;
    popup.dispatch('cancel', { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(popup.classList.contains('is-visible'), false);
    assert.equal(popup.open, false);
  });

  test.it('弹窗内容经 <template> DocumentFragment 与 isBackLink 清洗，剥离跨文件回链与书内属性', () => {
    const { Annotations, document } = createAnnotationsHarness();

    Annotations.init();
    Annotations._displayContent(
      '<style>body{display:none}</style><iframe srcdoc="危险"></iframe>' +
        '<a class="footnote-backref" href="#fnref1">↩</a>' +
        '<a href="chapter1.xhtml">返回</a>' +
        '<a href="javascript:alert(1)" onclick="alert(2)">危险链接文本</a>' +
        '<p class="book-style" style="position:fixed" onmouseover="alert(3)">安全正文</p>' +
        '<img src="javascript:alert(4)" onerror="alert(5)">',
      'chapter.xhtml#note'
    );
    const body = document.getElementById('annotation-body');
    const contentNodes = body.children.filter((el) => !el.classList.contains('annotation-jump-link'));
    const allTags = [];
    const allAttrs = [];
    const visit = (node) => {
      allTags.push(node.tagName);
      for (const a of node.attributes || []) allAttrs.push(a.name.toLowerCase());
      for (const c of node.children || []) visit(c);
    };
    contentNodes.forEach(visit);

    assert.equal(allTags.includes('STYLE'), false, '<style> 应被移除');
    assert.equal(allTags.includes('IFRAME'), false, '<iframe> 应被移除');
    assert.equal(allTags.includes('IMG'), false, '<img> 应被移除');
    assert.deepEqual(allAttrs, [], 'footnote 模式应剥离全部书内属性（href/onclick/style/class/onmouseover）');
    const text = contentNodes.map((n) => n.textContent).join('');
    assert.doesNotMatch(text, /↩|返回/, 'DOM 级回链清理应移除 footnote-backref 与跨文件返回链接');
    assert.match(text, /安全正文/);
  });

  test.it('isBackLink 覆盖 4 阶段（语义 / class / 字形词 / 无 <sup> 块首）', () => {
    const { Annotations } = createAnnotationsHarness();
    const mkLink = (opts = {}) => ({
      textContent: opts.text ?? '',
      className: opts.cls ?? '',
      parentElement: opts.parent ?? { tagName: 'P', textContent: opts.blockText ?? opts.text ?? '' },
      getAttribute: (k) => opts.attrs?.[k] ?? '',
      getAttributeNS: (ns, k) => opts.nsAttrs?.[`${ns}:${k}`] ?? '',
      closest: (sel) => (opts.closest?.(sel) ?? (/p, li/.test(sel) ? (opts.block ?? opts.parent) : null)),
      querySelector: (sel) => (sel === 'sup' ? (opts.hasSup ? {} : null) : null)
    });

    // 阶段 1: 语义 epub:type / role=doc-backlink
    assert.equal(Annotations.isBackLink(mkLink({ attrs: { 'epub:type': 'backlink' }, text: 'x' })), true);
    assert.equal(Annotations.isBackLink(mkLink({ attrs: { role: 'doc-backlink' }, text: 'x' })), true);
    // 阶段 2: class 命中 backref/backlink/return
    assert.equal(Annotations.isBackLink(mkLink({ cls: 'fn-backref', text: 'note' })), true);
    // 阶段 3: 字形词（↩ / [返回]）
    assert.equal(Annotations.isBackLink(mkLink({ text: '↩' })), true);
    assert.equal(Annotations.isBackLink(mkLink({ text: '返回' })), true);
    // 阶段 4: 无 <sup> 的块首数字/方括号短标记 -> 回跳；嵌套 <sup> 则保留为前向引用
    assert.equal(Annotations.isBackLink(mkLink({ text: '[1]', blockText: '[1] 脚注正文说明' })), true);
    assert.equal(Annotations.isBackLink(mkLink({ text: '[1]', blockText: '[1] 正文', parent: { tagName: 'SUP', textContent: '[1] 正文' } })), false);
    assert.equal(Annotations.isBackLink(mkLink({ text: '[1]', blockText: '前面有字 [1]' })), false);
  });

  test.it('isFootnoteLink 识别启发式规则、XML 命名空间、FB2 notes 与拦截危险协议', () => {
    const { Annotations } = createAnnotationsHarness();
    const baseCtx = (extra = {}) => ({
      hasNavBlocks: false,
      doc: null,
      ...extra
    });

    // CSS vertical-align: super 上标
    const supLink = {
      textContent: 'a', className: '', id: '', parentElement: { tagName: 'SPAN' }, firstElementChild: null,
      ownerDocument: { defaultView: { getComputedStyle: () => ({ verticalAlign: 'super' }) } },
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml#t' : ''), getAttributeNS: () => '',
      closest: () => null, querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(supLink, baseCtx()), true);

    // 孤立长链接 & 四位年份排除 & 显式 noteref 优先
    const longParent = { tagName: 'P', textContent: 'Long Appendix Notes' };
    const longLink = {
      textContent: 'Long Appendix Notes', className: '', id: '', parentElement: longParent, firstElementChild: null,
      ownerDocument: { defaultView: { getComputedStyle: () => ({ verticalAlign: 'baseline' }) } },
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml#n1' : ''), getAttributeNS: () => '',
      closest: (s) => (s.includes('p, li') ? longParent : null), querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(longLink, baseCtx()), false);

    const yearParent = { tagName: 'P', textContent: 'The year 1984 appears in this paragraph.' };
    const yearLink = {
      textContent: '1984', className: '', id: '', parentElement: yearParent, firstElementChild: null,
      ownerDocument: { defaultView: { getComputedStyle: () => ({ verticalAlign: 'baseline' }) } },
      getAttribute: (n) => (n === 'href' ? '#note1984' : ''), getAttributeNS: () => '',
      closest: (s) => (s.includes('p, li') ? yearParent : null), querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(yearLink, baseCtx()), false);

    yearLink.getAttribute = (n) => (n === 'href' ? '#note1984' : (n === 'epub:type' ? 'noteref' : ''));
    assert.equal(Annotations.isFootnoteLink(yearLink, baseCtx()), true);

    // data: / tel: 拦截
    const protoLink = (href) => ({
      getAttribute: (n) => (n === 'href' ? href : ''), getAttributeNS: () => '',
      textContent: '[1]', closest: () => null, parentElement: null
    });
    assert.equal(Annotations.isFootnoteLink(protoLink('data:text/html;base64,x#f'), baseCtx()), false);
    assert.equal(Annotations.isFootnoteLink(protoLink('tel:12345#f'), baseCtx()), false);

    // 同文档/跨文档目标前置压低弱阳性但保留 noteref/sup
    const doc = {};
    const target = { tagName: 'DIV', className: '', ownerDocument: doc, getAttribute: () => '', getAttributeNS: () => '', closest: () => null };
    doc.getElementById = () => target;
    const prevTargetLink = {
      textContent: 'note', className: 'note-ref', id: '', parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null, ownerDocument: doc,
      getAttribute: (n) => (n === 'href' ? '#note42' : ''), getAttributeNS: () => '',
      closest: () => null, querySelector: () => null, compareDocumentPosition: (node) => (node === target ? 2 : 0)
    };
    assert.equal(Annotations.isFootnoteLink(prevTargetLink, baseCtx({ doc })), false);

    // 无 # 的 <sup> + 短标记单文件注释应放行，而 Stage 3 的 vertical-align: bottom 不再误判为上标
    const noHashSupLink = {
      textContent: '[1]', className: '', id: '', parentElement: { tagName: 'SUP', textContent: '[1]' },
      firstElementChild: null, ownerDocument: null,
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml' : ''), getAttributeNS: () => '',
      closest: (s) => (s === 'sup' ? { tagName: 'SUP' } : null), querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(noHashSupLink, baseCtx()), true);

    const bottomAlignLink = {
      textContent: 'note', className: '', id: '', parentElement: { tagName: 'SPAN' }, firstElementChild: null,
      ownerDocument: { defaultView: { getComputedStyle: () => ({ verticalAlign: 'bottom' }) } },
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml#t' : ''), getAttributeNS: () => '',
      closest: () => null, querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(bottomAlignLink, baseCtx()), false);

    // 跨文档目标位于当前 section 之后保留 fragment 弱阳性；之前压低
    const crossLink = {
      textContent: 'note', className: 'note-ref', id: '', parentElement: { tagName: 'SPAN', textContent: 'note' },
      firstElementChild: null, ownerDocument: null,
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml#note42' : ''), getAttributeNS: () => '',
      closest: () => null, querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(crossLink, baseCtx({
      currentSpineIndex: 1, currentSpineHref: 'chapter.xhtml',
      book: {
        spine: [{ zipPath: 'intro.xhtml' }, { zipPath: 'chapter.xhtml' }, { zipPath: 'mid.xhtml' }, { zipPath: 'notes.xhtml' }],
        resolveHref: (_base, h) => ({ spineIndex: h === 'notes.xhtml' ? 3 : -1, zipPath: h })
      }
    })), true);
    assert.equal(Annotations.isFootnoteLink(crossLink, baseCtx({
      currentSpineIndex: 3, currentSpineHref: 'end.xhtml',
      book: {
        spine: [{ zipPath: 'notes.xhtml' }, { zipPath: 'a.xhtml' }, { zipPath: 'b.xhtml' }, { zipPath: 'end.xhtml' }],
        resolveHref: (_base, h) => ({ spineIndex: h === 'notes.xhtml' ? 0 : -1, zipPath: h })
      }
    })), false);
  });

  test.it('识别 XML 命名空间 epub:type、FB2 notes body、_isTocList 短路与 _lookupSeq 防快点竞态覆写', async () => {
    const { Annotations } = createAnnotationsHarness();
    const asideFootnote = {
      tagName: 'ASIDE',
      getAttribute: () => null,
      getAttributeNS: (ns, local) => (ns === 'http://www.idpf.org/2007/ops' && local === 'type' ? 'footnote' : null),
      parentElement: null
    };
    const fnAnchor = {
      getAttribute: (n) => (n === 'href' ? '#ref1' : null),
      getAttributeNS: () => null,
      textContent: '↩',
      parentElement: asideFootnote,
      closest: () => null
    };
    const navToc = {
      tagName: 'NAV',
      getAttribute: () => null,
      getAttributeNS: (ns, local) => (ns === 'http://www.idpf.org/2007/ops' && local === 'type' ? 'toc' : null)
    };
    const docToc = {
      tagName: 'SECTION', id: '', className: '', querySelector: () => null,
      querySelectorAll: (s) => (String(s).includes('nav') ? [navToc] : [])
    };
    const ctxEmbeddedNav = Annotations._buildDocContext(docToc, { doc: docToc, sectionEl: docToc, zipPath: 'ch1.xhtml' }, { spine: [] });
    assert.equal(ctxEmbeddedNav.isTocContainerRoot, false, '章内嵌 <nav epub:type="toc"> 不应拉黑整章正文');
    assert.equal(ctxEmbeddedNav.hasNavBlocks, true, '含 <nav> 的章节应标记 hasNavBlocks');

    const epub2TocBody = {
      tagName: 'BODY', id: 'toc', className: '', querySelector: () => null, querySelectorAll: () => []
    };
    const ctxEpub2Toc = Annotations._buildDocContext(epub2TocBody, { doc: epub2TocBody, sectionEl: epub2TocBody, zipPath: 'toc.xhtml' }, { spine: [] });
    assert.equal(ctxEpub2Toc.isTocContainerRoot, true, 'EPUB2 <body id="toc"> 应由 isTocContainerRoot 拦截');

    const docFn = {
      tagName: 'SECTION', querySelector: () => null,
      querySelectorAll: () => []
    };
    const ctxFn = Annotations._buildDocContext(docFn, { doc: docFn, sectionEl: docFn, zipPath: 'ch1.xhtml' }, { spine: [] });
    assert.equal(Annotations.isFootnoteLink(fnAnchor, ctxFn), false, '点击态祖先链识别 epub:type="footnote" 容器内链接为非脚注触发源');
    const fb2NotesAnchor = {
      getAttribute: (n) => (n === 'href' ? '#ref2' : null),
      getAttributeNS: () => null,
      textContent: '[1]',
      parentElement: null,
      closest: (sel) => (String(sel).includes('data-body-name="notes"') ? {} : null)
    };
    assert.equal(Annotations.isFootnoteLink(fb2NotesAnchor, ctxFn), false, '点击态 closest 识别 FB2 notes body 容器内链接为非脚注触发源');

    assert.equal(Annotations._isTocList(null), false);
    assert.equal(Annotations._isTocList({ children: [{ tagName: 'LI', querySelector: () => ({ textContent: 'Short' }) }] }), false);

    // 点击态无预扫钩子：连点两注脚时 _lookupSeq 自动取消慢请求，防止旧注脚弹窗覆写
    const { document: doc } = createMockDocument();
    const sup = doc.createElement('sup');
    const fnLink = doc.createElement('a');
    fnLink.setAttribute('href', '#note-1');
    fnLink.textContent = '[1]';
    sup.appendChild(fnLink);
    fnLink.parentElement = sup;
    const normalLink = doc.createElement('a');
    normalLink.setAttribute('href', 'https://example.com');
    normalLink.textContent = 'Example';
    doc.body.children = [sup, normalLink];
    Annotations.book = { spine: [{ index: 0, zipPath: 'chapter1.xhtml', href: 'chapter1.xhtml' }] };
    fnLink.ownerDocument = doc;
    normalLink.ownerDocument = doc;
    assert.equal(fnLink.getAttribute('href'), '#note-1');
    assert.equal(fnLink.getAttribute('data-footnote-href'), null);
    assert.equal(normalLink.getAttribute('href'), 'https://example.com');
    const shownCalls = [];
    const origShowFootnote = Annotations.showFootnote;
    Annotations.showFootnote = async (href, el, cancelToken) => {
      shownCalls.push({ href, el, cancelToken });
      return true;
    };
    const handledFn = Annotations.tryHandleLinkClick({ href: '#note-1', element: fnLink, sourceSpineIndex: 0 });
    const firstToken = shownCalls[0]?.cancelToken;
    assert.equal(firstToken.cancelled, false);
    Annotations.tryHandleLinkClick({ href: '#note-2', element: fnLink, sourceSpineIndex: 0 });
    assert.equal(firstToken.cancelled, true, '同章连点新脚注应立即作废前一次慢查 cancelToken');
    const handledNormal = Annotations.tryHandleLinkClick({ href: 'https://example.com', element: normalLink, sourceSpineIndex: 0 });
    Annotations.showFootnote = origShowFootnote;
    assert.equal(handledFn, true, '点击态应识别脚注链接并接管');
    assert.equal(handledNormal, false, '普通外链不应被脚注模块拦截');

    const anchor = {
      nodeType: 1, tagName: 'A', textContent: '', innerHTML: '',
      nextSibling: { nodeType: 3, nodeValue: '第一句', textContent: '第一句', nextSibling: { nodeType: 1, tagName: 'HR', outerHTML: '<hr>' } }
    };
    assert.equal(Annotations._extractContent(anchor), '第一句');
    // <dl><dt>/<dd> 定义列表脚注提取相邻 <dd>
    const ddEl = { tagName: 'DD', textContent: '定义列表注释正文', innerHTML: '<p>定义列表注释正文</p>', nextElementSibling: null };
    const dtEl = { tagName: 'DT', textContent: '[1]', innerHTML: '<span>[1]</span>', nextElementSibling: ddEl };
    assert.match(Annotations._extractContent(dtEl), /定义列表注释正文/);
    // 百分比编码 CJK 锚点解码查找
    const cjkDoc = {
      getElementById: (id) => (id === '注1' ? { tagName: 'P', textContent: '中文注' } : null),
      querySelector: () => null
    };
    assert.ok(Annotations._findTarget(cjkDoc, '%E6%B3%A81'), '百分比编码 CJK 锚点应解码命中 id="注1"');
    const longText = '注'.repeat(2050);
    assert.match(Annotations._extractContent({ nodeType: 1, tagName: 'DIV', textContent: longText, innerHTML: `<p>${longText}</p>` }), /内容过长，请点击原文/);
  });

  test.it('跨章 DOM LRU 上限 5 淘汰、Method 4 原文预筛与同文档缺失短路、切书取消旧加载', async () => {
    const parsedDocs = [];
    const loadedSections = [];
    const { Annotations, document } = createAnnotationsHarness({
      DOMParser: class {
        parseFromString(str) {
          parsedDocs.push(str);
          const matchId = str.match(/id="([^"]+)"/)?.[1];
          return {
            getElementById(id) {
              if (id !== matchId) return null;
              return { tagName: 'DIV', textContent: `正文 ${id}`, innerHTML: `<p>正文 ${id}</p>` };
            },
            querySelector() { return null; }
          };
        }
      }
    });

    // 7 个章节，其中仅 ch6 包含 id="fn-method4"，Method 4 仅对唯一命中章做 DOMParser
    const spine = Array.from({ length: 7 }, (_, i) => ({
      index: i,
      zipPath: `ch${i}.xhtml`,
      href: `ch${i}.xhtml`
    }));
    const book = {
      spine,
      async getSectionRawHtml(s) {
        const idx = typeof s === 'number' ? s : s.index;
        loadedSections.push(`ch${idx}.xhtml`);
        if (idx === 6) return '<div id="fn-method4"><p>Method4命中</p></div>';
        return `<div id="fn-${idx}"><p>第${idx}章</p></div>`;
      }
    };

    Annotations.init();
    Annotations.setBook(book);

    // 依次加载 6 个章节（0..5），触发 LRU 上限 5 淘汰 ch0
    for (let i = 0; i < 6; i++) {
      const res = await Annotations._loadFromBook(`ch${i}.xhtml`, `fn-${i}`, { cancelled: false });
      assert.ok(res.html.includes(`fn-${i}`));
    }
    assert.equal(Annotations._sectionDocCache.size, 5, '跨章 DOM LRU 缓存上限应为 5');
    assert.equal(Annotations._sectionDocCache.has('ch0.xhtml'), false, '最早章节应被 LRU 淘汰');

    // 缓存命中 ch1 不再调用 getSectionRawHtml
    const beforeCount = loadedSections.length;
    await Annotations._loadFromBook('ch1.xhtml', 'fn-1', { cancelled: false });
    assert.equal(loadedSections.length, beforeCount);

    // Method 4 全书扫描：缺失路径但 id="fn-method4" 仅存在于 ch6，预筛后仅对 ch6 做 1 次 DOMParser
    parsedDocs.length = 0;
    const m4Res = await Annotations._loadFromBook('missing.xhtml', 'fn-method4', { cancelled: false });
    assert.equal(m4Res.href, 'ch6.xhtml');
    assert.equal(parsedDocs.length, 1, 'Method 4 原文预筛后应仅对唯一命中章调用 DOMParser');
    assert.equal(Annotations._targetIdIndex.get('fn-method4'), 'ch6.xhtml');

    // 同文档缺失锚点直接返回 false 不触发 Method 4
    const beforeM4 = loadedSections.length;
    const sameDocMiss = await Annotations.showFootnote('#missing-local', { document: { getElementById: () => null } }, { cancelled: false });
    assert.equal(sameDocMiss, false);
    assert.equal(loadedSections.length, beforeM4);

    // 指定 targetId 但原章未找到时不误返回整章 body
    const missTarget = await Annotations._loadFromBook('ch1.xhtml', 'not-found-id', { cancelled: false });
    assert.equal(missTarget, null);

    // 切书取消旧加载
    let resolveSlow;
    const slowBook = {
      spine: [{ index: 0, zipPath: 'slow.xhtml', href: 'slow.xhtml' }],
      getSectionRawHtml: () => new Promise((r) => { resolveSlow = r; })
    };
    Annotations.mount({ book: slowBook, renderer: createMockRenderer() });
    const slowP = Annotations.showFootnote('slow.xhtml#fn-slow', { document }, { cancelled: false });
    await Promise.resolve();
    Annotations.mount({ book: { spine: [] }, renderer: createMockRenderer() });
    resolveSlow('<div id="fn-slow">旧书</div>');
    await slowP;
    assert.equal(document.getElementById('annotation-popup').classList.contains('is-visible'), false);
    assert.equal(Annotations._targetIdIndex.size, 0);
  });

  test.it('link-click 触发 showFootnote 并在未弹窗时回退到 navigate 跳转', async () => {
    const { Annotations, document } = createAnnotationsHarness();
    const renderer = createMockRenderer();
    const navigated = [];

    Annotations.init();
    Annotations.mount({
      book: {
        spine: [{ index: 0, zipPath: 'ch1.xhtml', href: 'ch1.xhtml' }],
        resolveHref: (_cur, href) => ({ zipPath: 'ch2.xhtml', fragment: href.split('#')[1] || '' })
      },
      renderer,
      navigate: (t) => navigated.push(t)
    });

    const sec = document.createElement('section');
    sec.classList.add('epub-chapter');
    sec.dataset.spineIndex = '0';
    sec.isConnected = true;
    const targetEl = { tagName: 'DIV', textContent: '同章脚注内容', innerHTML: '<p>同章脚注内容</p>' };
    const fakeDoc = {
      getElementById: (id) => (id === 'fn-ok' ? targetEl : null),
      querySelector: () => null
    };
    const okLink = {
      ownerDocument: fakeDoc,
      closest: (s) => (s === 'sup' ? { tagName: 'SUP' } : null),
      parentElement: { tagName: 'SUP', textContent: '[1]' },
      textContent: '[1]',
      getAttributeNS: () => null,
      getAttribute: (n) => (n === 'href' ? '#fn-ok' : null)
    };
    const handledOk = Annotations.tryHandleLinkClick({ element: okLink, href: '#fn-ok' });
    assert.equal(handledOk, true);
    await flushAsync();
    assert.equal(document.getElementById('annotation-popup').classList.contains('is-visible'), true);
    assert.match(document.getElementById('annotation-body').textContent, /同章脚注内容/);
    Annotations.close();

    // 同文档目标未找到时 showFootnote 返回 false -> 回退触发 navigate
    const missLink = {
      ownerDocument: { getElementById: () => null, querySelector: () => null },
      closest: (s) => (s === 'sup' ? { tagName: 'SUP' } : (s === '.epub-chapter' ? sec : null)),
      parentElement: { tagName: 'SUP', textContent: '[2]' },
      textContent: '[2]',
      getAttributeNS: () => null,
      getAttribute: (n) => (n === 'href' ? '#fn-missing' : null)
    };
    const handledMiss = Annotations.tryHandleLinkClick({ element: missLink, href: '#fn-missing' });
    assert.equal(handledMiss, true);
    await flushAsync();
    assert.equal(navigated.length, 1);
    assert.equal(navigated[0]?.spineIndex, 0);
    assert.equal(navigated[0]?.fragment, 'fn-missing');
  });

  test.it('T16: Stage 0 拦截 <nav> 短标题与 EPUB2 目录根，但章内嵌 <nav epub:type="toc"> 仍放行正文脚注', () => {
    const { Annotations } = createAnnotationsHarness();
    const navToc = {
      tagName: 'NAV',
      getAttribute: () => null,
      getAttributeNS: (ns, local) => (ns === 'http://www.idpf.org/2007/ops' && local === 'type' ? 'toc' : null)
    };
    const chapterRoot = {
      tagName: 'SECTION', id: '', className: 'epub-chapter',
      querySelector: (s) => (String(s).includes('nav') ? navToc : null),
      querySelectorAll: (s) => (String(s).includes('nav') ? [navToc] : [])
    };
    const ctx = Annotations._buildDocContext(chapterRoot, { doc: chapterRoot, sectionEl: chapterRoot, zipPath: 'ch1.xhtml' }, { spine: [] });
    assert.equal(ctx.isTocContainerRoot, false);
    assert.equal(ctx.hasNavBlocks, true);

    // <nav> 内的短标题链接 (I / 1 / 带 <sup> / #filepos) 必须在 Stage 0 被拒绝
    const navShortLink = {
      textContent: 'I', className: '', id: '', parentElement: { tagName: 'LI', textContent: 'I' },
      firstElementChild: null,
      getAttribute: (n) => (n === 'href' ? 'ch1.xhtml#filepos100' : ''),
      getAttributeNS: () => '',
      closest: (sel) => (sel === 'nav' ? navToc : null),
      querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(navShortLink, ctx), false, '<nav> 内短罗马数字与 #filepos 链接应在 Stage 0 被拦截');

    const navSupLink = {
      textContent: '[1]', className: '', id: '', parentElement: { tagName: 'SUP', textContent: '[1]' },
      firstElementChild: null,
      getAttribute: (n) => (n === 'href' ? 'ch1.xhtml#n1' : ''),
      getAttributeNS: () => '',
      closest: (sel) => (sel === 'nav' ? navToc : (sel === 'sup' ? { tagName: 'SUP' } : null)),
      querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(navSupLink, ctx), false, '<nav> 内即便嵌套 <sup> 也应在 Stage 0 被拦截');

    // 同章正文中的合法脚注必须放行
    const bodyFootnoteLink = {
      textContent: '[1]', className: '', id: '', parentElement: { tagName: 'SUP', textContent: '[1]' },
      firstElementChild: null,
      getAttribute: (n) => (n === 'href' ? 'notes.xhtml#fn1' : ''),
      getAttributeNS: () => '',
      closest: (sel) => (sel === 'sup' ? { tagName: 'SUP' } : null),
      querySelector: () => null
    };
    assert.equal(Annotations.isFootnoteLink(bodyFootnoteLink, ctx), true, '含内嵌 <nav> 的章节正文合法脚注应放行');

    // EPUB2 <body class="toc"> 根容器拦截
    const epub2Toc = { tagName: 'BODY', id: '', className: 'toc', querySelector: () => null, querySelectorAll: () => [] };
    const ctxToc = Annotations._buildDocContext(epub2Toc, { doc: epub2Toc, sectionEl: epub2Toc, zipPath: 'toc.xhtml' }, { spine: [] });
    assert.equal(ctxToc.isTocContainerRoot, true);
    assert.equal(Annotations.isFootnoteLink(bodyFootnoteLink, ctxToc), false, 'EPUB2 <body class="toc"> 应整体拦截');
  });

  test.it('T16: #filepos 放行 Kindle 短注释/上标/noteCls，拦截长句交叉引用与回跳', () => {
    const { Annotations } = createAnnotationsHarness();
    const book = {
      spine: [
        { index: 0, zipPath: 'part0001.html', href: 'part0001.html' },
        { index: 1, zipPath: 'part0002.html', href: 'part0002.html' },
        { index: 2, zipPath: 'part0012.html', href: 'part0012.html' }
      ],
      resolveHref: (_base, h) => {
        const clean = h.split('#')[0];
        const idx = book.spine.findIndex((s) => s.zipPath === clean);
        return idx >= 0 ? { spineIndex: idx, zipPath: clean, fragment: h.split('#')[1] || '' } : null;
      }
    };
    const ctx = { isTocContainerRoot: false, hasNavBlocks: false, currentSpineIndex: 1, currentSpineHref: 'part0002.html', book, doc: null };
    const mkFileposLink = (opts) => ({
      textContent: opts.text,
      className: opts.cls || '',
      id: '',
      parentElement: opts.parent || { tagName: 'P', textContent: `前置正文说明 ${opts.text} 后置正文说明补充内容` },
      firstElementChild: null,
      ownerDocument: opts.supStyle ? { defaultView: { getComputedStyle: () => ({ verticalAlign: 'super' }) } } : null,
      getAttribute: (n) => (n === 'href' ? opts.href : ''),
      getAttributeNS: () => '',
      closest: (sel) => (opts.hasSup && sel === 'sup' ? { tagName: 'SUP' } : (sel.includes('p, li') ? (opts.parent || { tagName: 'P', textContent: `前置正文说明 ${opts.text} 后置正文说明补充内容` }) : null)),
      querySelector: () => null
    });

    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0012.html#filepos987654', text: '注1' }), ctx), true, '放行 Kindle 注1');
    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0012.html#filepos987654', text: 'Note 12' }), ctx), true, '放行 Kindle Note 12');
    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0012.html#filepos987654', text: '详见注释说明文字超过十二个字', supStyle: true }), ctx), true, '放行 CSS 上标样式');
    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0012.html#filepos987654', text: '详见注释说明文字超过十二个字', cls: 'fn-ref' }), ctx), true, '放行 noteCls');
    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0012.html#filepos987654', text: '参见关于工业革命的详细背景说明' }), ctx), false, '拦截长句交叉引用');
    assert.equal(Annotations.isFootnoteLink(mkFileposLink({ href: 'part0001.html#filepos123', text: '注1' }), ctx), false, '拦截向前回跳的 #filepos');
  });

  test.it('T16: Step 2.5 basename 多候选按目录邻近度消歧且不污染裸 _targetIdIndex', async () => {
    const { Annotations } = createAnnotationsHarness({
      DOMParser: class {
        parseFromString(str) {
          const matchId = str.match(/id="([^"]+)"/)?.[1];
          const text = str.match(/<p>([^<]+)<\/p>/)?.[1] || '';
          return {
            getElementById: (id) => (id === matchId ? { tagName: 'DIV', textContent: text, innerHTML: `<p>${text}</p>` } : null),
            querySelector: () => null
          };
        }
      }
    });

    const book = {
      spine: [
        { index: 0, zipPath: 'vol1/ch1.xhtml', href: 'vol1/ch1.xhtml' },
        { index: 1, zipPath: 'vol1/notes.xhtml', href: 'vol1/notes.xhtml' },
        { index: 2, zipPath: 'vol2/ch1.xhtml', href: 'vol2/ch1.xhtml' },
        { index: 3, zipPath: 'vol2/notes.xhtml', href: 'vol2/notes.xhtml' },
        { index: 4, zipPath: 'vol3/notes.xhtml', href: 'vol3/notes.xhtml' }
      ],
      resolveHref: () => null,
      async getSectionRawHtml(s) {
        const idx = typeof s === 'number' ? s : s.index;
        if (idx === 1) return '<div id="fn1"><p>第一卷注释内容</p></div>';
        if (idx === 3) return '<div id="fn1"><p>第二卷注释内容</p></div>';
        if (idx === 4) return '<div id="fn1"><p>第三卷干扰注释</p></div>';
        return '<div><p>正文</p></div>';
      }
    };

    Annotations.init();
    Annotations.setBook(book);

    const resVol2 = await Annotations._loadFromBook('broken/notes.xhtml', 'fn1', { cancelled: false }, Annotations._currentContext(), 'vol2/ch1.xhtml');
    assert.equal(resVol2?.href, 'vol2/notes.xhtml', 'vol2 应按最长共享目录前缀优先命中 vol2/notes.xhtml');
    assert.match(resVol2?.html || '', /第二卷注释内容/);
    assert.equal(Annotations._targetIdIndex.has('fn1'), false, '重名 basename 文件禁止写入裸 key _targetIdIndex');

    const resVol1 = await Annotations._loadFromBook('broken/notes.xhtml', 'fn1', { cancelled: false }, Annotations._currentContext(), 'vol1/ch1.xhtml');
    assert.equal(resVol1?.href, 'vol1/notes.xhtml', 'vol1 应正确命中 vol1/notes.xhtml 不受 vol2 污染');
    assert.match(resVol1?.html || '', /第一卷注释内容/);
  });

  test.it('T16: EpubSanitizer 缺失时 fail-closed 降级纯文本，Method 4 遵守 24 章与 180ms 熔断', async () => {
    // 1. EpubSanitizer 缺失 fail-closed 纯文本降级
    const { Annotations: noSanAnnotations, document: noSanDoc } = createAnnotationsHarness({
      EpubSanitizer: undefined
    });
    noSanAnnotations.init();
    noSanAnnotations._displayContent('<script>alert(1)</script><p><b>纯文本降级</b></p>', 'ch1.xhtml#n1');
    const body = noSanDoc.getElementById('annotation-body');
    const contentNodes = body.children.filter((el) => !el.classList.contains('annotation-jump-link'));
    assert.equal(contentNodes.length, 1);
    assert.equal(contentNodes[0].tagName, 'P');
    assert.equal(contentNodes[0].children.length, 0, 'fail-closed 降级应仅输出纯文本无子标签');
    assert.match(contentNodes[0].textContent, /纯文本降级/);

    // 2. Method 4 24 章熔断
    const { Annotations } = createAnnotationsHarness();
    let scanCalls = 0;
    const book30 = {
      spine: Array.from({ length: 30 }, (_, i) => ({ index: i, zipPath: `s${i}.xhtml`, href: `s${i}.xhtml` })),
      async getSectionRawHtml(idx) {
        scanCalls++;
        if (idx === 0) return '<div id="deep-fn"><p>远端注释</p></div>';
        return '<div><p>无关内容</p></div>';
      }
    };
    Annotations.init();
    Annotations.setBook(book30);
    const res24 = await Annotations._loadFromBook('missing.xhtml', 'deep-fn', { cancelled: false });
    assert.equal(res24, null, '超过 24 章熔断应返回 null');
    assert.equal(scanCalls, 24, 'Method 4 最多扫描 24 章');

    // 3. Method 4 180ms 预算熔断
    let nowVal = 1000;
    let timeScanCalls = 0;
    const { Annotations: timeAnnotations } = createAnnotationsHarness({
      Date: { now: () => nowVal }
    });
    timeAnnotations.init();
    timeAnnotations.setBook({
      spine: Array.from({ length: 10 }, (_, i) => ({ index: i, zipPath: `t${i}.xhtml`, href: `t${i}.xhtml` })),
      async getSectionRawHtml() {
        timeScanCalls++;
        nowVal += 200;
        return '<div><p>慢章</p></div>';
      }
    });
    const resTimeout = await timeAnnotations._loadFromBook('missing.xhtml', 'slow-fn', { cancelled: false });
    assert.equal(resTimeout, null);
    assert.equal(timeScanCalls, 1, '超过 180ms 预算后应在完成当前章即刻熔断');
  });

  test.it('空锚点收集跳过 HTML Comment/PI 节点，且 showFootnote 优先调用 renderer.getCurrentChapterInfo()', async () => {
    const { Annotations } = createAnnotationsHarness();
    // 1. 删 XMLSerializer 兜底后，Comment (nodeType=8) / PI (nodeType=7) 不得泄露进脚注文本
    const textNode = { nodeType: 3, nodeValue: '真实脚注正文', textContent: '真实脚注正文', nextSibling: null };
    const piNode = { nodeType: 7, textContent: 'secret-pi', nextSibling: textNode };
    const commentNode = { nodeType: 8, textContent: 'TODO: internal note', nextSibling: piNode };
    const emptyAnchor = { tagName: 'A', textContent: '', nextSibling: commentNode };
    const extracted = Annotations._extractContent(emptyAnchor);
    assert.match(extracted, /真实脚注正文/);
    assert.doesNotMatch(extracted, /TODO|internal note|secret-pi/);

    // 2. showFootnote / _loadFromBook 优先使用 getCurrentChapterInfo() 而不触发全量 getCurrentLocation()
    let chapterInfoCalls = 0;
    let locationCalls = 0;
    const renderer = {
      getCurrentChapterInfo() {
        chapterInfoCalls++;
        return { spineIndex: 0, href: 'OEBPS/ch1.xhtml', zipPath: 'OEBPS/ch1.xhtml' };
      },
      getCurrentLocation() {
        locationCalls++;
        return { href: 'OEBPS/ch1.xhtml' };
      }
    };
    const book = {
      spine: [
        { index: 0, zipPath: 'OEBPS/ch1.xhtml', href: 'ch1.xhtml' },
        { index: 1, zipPath: 'OEBPS/notes.xhtml', href: 'notes.xhtml' }
      ],
      resolveHref(base, rel) {
        if (base === 'OEBPS/ch1.xhtml' && rel.startsWith('notes.xhtml')) {
          return { spineIndex: 1, zipPath: 'OEBPS/notes.xhtml', fragment: 'fn1' };
        }
        return null;
      },
      async getSectionRawHtml() {
        return '<div id="fn1"><p>跨章注释内容</p></div>';
      }
    };
    Annotations.init();
    Annotations.mount({ book, renderer });
    const shown = await Annotations.showFootnote('notes.xhtml#fn1', {});
    assert.equal(shown, true);
    assert.ok(chapterInfoCalls >= 1, '应优先调用 getCurrentChapterInfo()');
    assert.equal(locationCalls, 0, '存在 getCurrentChapterInfo() 时不应回退调用 getCurrentLocation()');
  });
});
