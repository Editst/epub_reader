'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMockDocument } = require('../../helpers/browser_env');
const { createTocHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('TOC 目录模块', () => {
  test.it('init 重复调用不叠加顶层监听，unmount 后重新 mount 仍可响应 T 键与 #btn-toc', () => {
    const { TOC, document } = createTocHarness();
    const count = (el, type) => (el.listeners.get(type) || []).length;

    TOC.init();
    TOC.init();
    assert.equal(count(document.getElementById('btn-toc'), 'click'), 1);
    assert.equal(count(document.getElementById('btn-toc-close'), 'click'), 1);
    assert.equal(count(document.getElementById('sidebar-overlay'), 'click'), 1);

    const sidebar = document.getElementById('sidebar');
    const btnToc = document.getElementById('btn-toc');
    TOC.mount({ book: { toc: [] }, renderer: createMockRenderer() });
    TOC.unmount();
    TOC.mount({ book: { toc: [] }, renderer: createMockRenderer() });

    assert.equal(sidebar.classList.contains('open'), false);
    btnToc.dispatch('click', {});
    assert.equal(sidebar.classList.contains('open'), true, '切书重挂载后点击 #btn-toc 不应重复触发导致自关');
    btnToc.dispatch('click', {});
    assert.equal(sidebar.classList.contains('open'), false);

    document.dispatchEvent('keydown', { key: 't', target: document.body });
    assert.equal(sidebar.classList.contains('open'), true, 'unmount 后重挂载应响应小写 t 快捷键');
    document.dispatchEvent('keydown', { key: 'T', target: document.body });
    assert.equal(sidebar.classList.contains('open'), false, '应对大写 T 同样支持切换');
  });

  test.it('build 支持 4 级以上嵌套目录封顶至 level-3，mount({ book: null }) 安全归零', () => {
    const { TOC, document } = createTocHarness();
    TOC.init();
    TOC.mount({
      book: {
        toc: [
          {
            label: 'L1',
            href: 'c1.xhtml',
            subitems: [{
              label: 'L2',
              href: 'c2.xhtml',
              subitems: [{
                label: 'L3',
                href: 'c3.xhtml',
                subitems: [{ label: 'L4', href: 'c4.xhtml' }]
              }]
            }]
          }
        ]
      },
      renderer: createMockRenderer()
    });

    const items = document.getElementById('toc-container').querySelectorAll('.toc-item');
    assert.equal(items.length, 4);
    assert.match(items[0].className, /\btoc-item-level-1\b/);
    assert.match(items[1].className, /\btoc-item-level-2\b/);
    assert.match(items[2].className, /\btoc-item-level-3\b/);
    assert.match(items[3].className, /\btoc-item-level-3\b/, '第 4 级目录必须封顶为 level-3');

    TOC.mount({ book: null, renderer: null });
    assert.equal(TOC.book, null);
    assert.equal(document.getElementById('toc-container').children.length, 0);
    TOC.unmount();
  });

  test.it('setActive 精确匹配 href（不把 ch1 误标 ch10）且同章多 #fragment 分别高亮', () => {
    const { TOC, document } = createTocHarness({
      ReaderRuntime: {
        getTocItemLabel(item) { return item && item.label != null ? String(item.label).trim() : ''; },
        isTocHrefMatch(itemHref, currentHref) {
          const currentBase = String(currentHref || '').split('#')[0];
          const itemBase = String(itemHref || '').split('#')[0];
          return !!currentBase && !!itemBase && (
            currentBase === itemBase ||
            currentBase.endsWith('/' + itemBase) ||
            itemBase.endsWith('/' + currentBase)
          );
        }
      }
    });

    TOC.init();
    TOC.mount({
      book: {
        toc: [
          { label: '第一章', href: 'text/ch1.xhtml', zipPath: 'text/ch1.xhtml' },
          { label: '第十章', href: 'text/ch10.xhtml', zipPath: 'text/ch10.xhtml' }
        ]
      },
      renderer: createMockRenderer()
    });

    TOC.setActive('text/ch10.xhtml#p1');
    let items = document.getElementById('toc-container').querySelectorAll('.toc-item');
    assert.equal(items.length, 2);
    assert.equal(items[0].classList.contains('active'), false);
    assert.equal(items[1].classList.contains('active'), true);

    // 同章多 #fragment 目录项（使用真实 #toc-container 与 #sidebar）
    TOC.build([
      { label: '第一节', href: 'ch1.xhtml#sec1', zipPath: 'OEBPS/ch1.xhtml' },
      { label: '第二节', href: 'ch1.xhtml#sec2', zipPath: 'OEBPS/ch1.xhtml' }
    ]);
    TOC.setActive('OEBPS/ch1.xhtml#sec2');
    items = document.getElementById('toc-container').querySelectorAll('.toc-item');
    assert.equal(items[0].classList.contains('active'), false);
    assert.equal(items[1].classList.contains('active'), true);
  });

  test.it('setActive 与 open 在侧栏打开时调用 activeItem.scrollIntoView', () => {
    const { TOC, document } = createTocHarness({
      ReaderRuntime: {
        getTocItemLabel(item) { return item?.label || ''; },
        isTocHrefMatch(cur, target) { return cur === target; }
      }
    });
    const sidebar = document.getElementById('sidebar');
    const scrollCalls = [];

    TOC.init();
    TOC.mount({
      book: {
        toc: [
          { label: 'Item 1', href: 'p1.xhtml', zipPath: 'p1.xhtml' },
          { label: 'Item 2', href: 'p2.xhtml', zipPath: 'p2.xhtml' }
        ]
      },
      renderer: createMockRenderer()
    });

    const items = document.getElementById('toc-container').querySelectorAll('.toc-item');
    items.forEach((item, idx) => {
      item.scrollIntoView = (opt) => { scrollCalls.push({ idx, opt }); };
    });

    sidebar.classList.add('open');
    TOC.setActive('p2.xhtml');
    assert.equal(scrollCalls.length, 1);
    assert.equal(scrollCalls[0].idx, 1);
    assert.equal(scrollCalls[0].opt.block, 'nearest');

    sidebar.classList.remove('open');
    TOC.open();
    assert.equal(scrollCalls.length, 2, 'open() 时应将当前激活目录项滚入视口');
  });

  test.it('点击目录项统一通过 navigate 回调导航并委托 panelController 维护互斥', () => {
    const navigated = [];
    const directDisplays = [];
    const { TOC, document, panelController } = createTocHarness({
      ReaderRuntime: {
        getTocItemLabel: (item) => item?.label || '',
        safeNavigate: async (nav, _r, target) => nav(target)
      }
    });
    const renderer = createMockRenderer({
      display(target) { directDisplays.push(target); }
    });

    TOC.init();
    TOC.mount({
      book: { toc: [{ label: '目录章节', href: 'toc.xhtml', zipPath: 'toc.xhtml' }] },
      renderer,
      navigate: (target) => navigated.push(target),
      panelController
    });

    TOC.open();
    assert.equal(panelController.isOpen(document.getElementById('sidebar')), true);

    document.getElementById('toc-container').children[0].click();
    assert.deepEqual(navigated, ['toc.xhtml']);
    assert.deepEqual(directDisplays, []);
    assert.equal(panelController.isOpen(document.getElementById('sidebar')), false);
  });

  test.it('<dialog open> 打开期间拦截 T 键，关闭后恢复', () => {
    const { TOC, document } = createTocHarness();
    let openDialog = { tagName: 'DIALOG' };
    document.querySelector = (sel) => (String(sel) === 'dialog[open]' ? openDialog : null);

    TOC.init();
    TOC.mount({ book: { toc: [] }, renderer: createMockRenderer() });

    document.dispatchEvent('keydown', { key: 't', target: document.body });
    assert.equal(document.getElementById('sidebar').classList.contains('open'), false);

    openDialog = null;
    document.dispatchEvent('keydown', { key: 't', target: document.body });
    assert.equal(document.getElementById('sidebar').classList.contains('open'), true);
  });
});
