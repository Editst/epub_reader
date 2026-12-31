'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWindowScript } = require('../../helpers/browser_env');
const { MockDomNode, createTreeWalker } = require('../../helpers/browser_env');
const makeSimpleTreeWalker = (root) => createTreeWalker(root, 4);
const createTreeElement = (tag, attrs = {}) => {
  const el = new MockDomNode(1, tag, attrs.id || '');
  if (attrs.className) el.className = attrs.className;
  for (const [k, v] of Object.entries(attrs)) {
    if (k !== 'id' && k !== 'className') el.setAttribute(k, v);
  }
  return el;
};
const createTreeText = (text) => {
  const t = new MockDomNode(3);
  t._text = String(text ?? '');
  return t;
};

loadWindowScript(path.resolve('src/engine/epub-anchor.js'));
const EpubAnchor = global.EpubAnchor;

function attachDoc(root, opts = {}) {
  const doc = {
    createTreeWalker: opts.noTreeWalker ? undefined : (target) => makeSimpleTreeWalker(target, 0x04),
    createRange() {
      return {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        _node: null,
        setStart(n, o) { this.startContainer = n; this.startOffset = o; },
        setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
        selectNodeContents(n) {
          this._node = n;
          this.startContainer = n;
          this.startOffset = 0;
          this.endContainer = n;
          this.endOffset = n?.data?.length || n?.childNodes?.length || 0;
        },
        getBoundingClientRect() {
          if (typeof opts.getRect === 'function') {
            return opts.getRect(this);
          }
          return { left: 10, top: 10, right: 50, bottom: 30, width: 40, height: 20 };
        }
      };
    },
    caretRangeFromPoint: opts.caretRangeFromPoint
  };
  const bind = (n) => {
    n.ownerDocument = doc;
    for (const c of n.childNodes || []) bind(c);
  };
  bind(root);
  return doc;
}

function makeTextTree(chunks, opts = {}) {
  const root = createTreeElement('div');
  const textNodes = chunks.map((txt) => {
    const tn = createTreeText(txt);
    tn.data = txt;
    root.appendChild(tn);
    return tn;
  });
  const doc = attachDoc(root, opts);
  return { root, doc, textNodes };
}

test.describe('EpubAnchor DOM 唯一坐标与 W3C 自愈契约', () => {
  test.it('encodePoint / encodeRange / parse 编解码一致且拒绝 NaN 与非法格式', () => {
    assert.equal(EpubAnchor.encodePoint(2, 145), 'p:2:145');
    assert.equal(EpubAnchor.encodeRange(3, 10, 42), 'r:3:10:42');
    assert.equal(EpubAnchor.encodePoint(NaN, -5), 'p:0:0');
    assert.equal(EpubAnchor.encodeRange(Number('bad'), 3.9, 1.2), 'r:0:3:3');
    assert.deepEqual(EpubAnchor.parse('p:2:145'), { type: 'point', s: 2, o: 145 });
    assert.deepEqual(EpubAnchor.parse('r:3:10:42'), { type: 'range', s: 3, o: 10, e: 42 });
    assert.equal(EpubAnchor.parse('epubcfi(/6/4!)'), null);
    assert.equal(EpubAnchor.parse('r:1:20:10'), null);
  });

  test.it('buildTextIndex / offsetToRange / rangeToOffset 精确往返（含反向 Range 与空容器兜底）', () => {
    const { root, doc } = makeTextTree(['第一章 ', '你好世界，', '这是一段测试文本。']);
    const index = EpubAnchor.buildTextIndex(root);
    assert.equal(index.text, '第一章 你好世界，这是一段测试文本。');
    assert.equal(index.totalLength, 18);

    const range = EpubAnchor.offsetToRange(doc, index, 4, 13);
    assert.equal(range.startContainer.textContent, '你好世界，');
    assert.equal(range.startOffset, 0);
    assert.equal(range.endContainer.textContent, '这是一段测试文本。');
    assert.equal(range.endOffset, 4);
    assert.deepEqual(EpubAnchor.rangeToOffset(index, range), { o: 4, e: 13 });

    // 反向 Range (o > e) 自动交换对齐
    const revRange = {
      startContainer: range.endContainer,
      startOffset: range.endOffset,
      endContainer: range.startContainer,
      endOffset: range.startOffset
    };
    assert.deepEqual(EpubAnchor.rangeToOffset(index, revRange), { o: 4, e: 13 });

    // 越界夹紧与空索引安全返回
    const clamped = EpubAnchor.offsetToRange(doc, index, -10, 999);
    assert.deepEqual(EpubAnchor.rangeToOffset(index, clamped), { o: 0, e: 18 });
    assert.equal(EpubAnchor.offsetToRange(doc, { nodes: [], starts: [], totalLength: 0 }, 0, 1), null);
  });

  test.it('resolveWithQuote 快路径、上下文与距离消歧及 \\u00a0/正则元字符跨空白自愈', () => {
    const { root } = makeTextTree([
      '序言：目标短语出现一次。',
      '前缀A 重复词(v1) 后缀B。',
      '中间插播了一段文本。',
      '前缀A 重复词(v1) 后缀B。',
      '正文：目标短语出现在这里，紧随其后的唯一后缀。'
    ]);
    const index = EpubAnchor.buildTextIndex(root);
    const secondStart = index.text.lastIndexOf('目标短语');
    const quote = EpubAnchor.extractQuote(index, secondStart, secondStart + 4, 10);

    assert.deepEqual(
      EpubAnchor.resolveWithQuote(index, { o: secondStart, e: secondStart + 4, ...quote }),
      { o: secondStart, e: secondStart + 4, repaired: false }
    );
    assert.deepEqual(
      EpubAnchor.resolveWithQuote(index, { o: 0, e: 4, ...quote }),
      { o: secondStart, e: secondStart + 4, repaired: true }
    );

    // 两个候选的 prefix/suffix 完全一致时按与原 o 的距离更近消歧
    const dup2 = index.text.lastIndexOf('重复词(v1)');
    const healedNearest = EpubAnchor.resolveWithQuote(index, {
      o: dup2 - 2,
      e: dup2 + 5,
      text: '重复词(v1)',
      prefix: '前缀A ',
      suffix: ' 后缀B。'
    });
    assert.equal(healedNearest.o, dup2);
    assert.equal(healedNearest.repaired, true);

    // 含 \u00a0 与正则特殊字符跨空白归一化匹配：findNthOccurrence 归一化 \u00a0，resolveWithQuote 进一步折合多连续空白
    const { root: wsRoot } = makeTextTree(['Hello\u00a0C++ world!  Repeat:  hello C++   world!']);
    const wsIndex = EpubAnchor.buildTextIndex(wsRoot);
    assert.deepEqual(EpubAnchor.findNthOccurrence(wsIndex, 'hello c++ world', 0), { o: 0, e: 15 });
    const wsHealed = EpubAnchor.resolveWithQuote(wsIndex, {
      o: 999,
      e: 1005,
      text: 'hello C++ world',
      prefix: 'Repeat:  ',
      suffix: '!'
    });
    assert.ok(wsHealed && wsHealed.repaired === true && wsHealed.o > 20);
  });

  test.it('buildTextIndex 过滤全部不可见/注音标签，且支持无 createTreeWalker 递归回退', () => {
    const txt = (s) => {
      const t = createTreeText(s);
      t.data = s;
      return t;
    };
    const root = createTreeElement('div');
    const p1 = createTreeElement('p');
    p1.appendChild(txt('可见正文'));
    const ruby = createTreeElement('ruby');
    ruby.appendChild(txt('汉字'));
    const rt = createTreeElement('rt');
    rt.appendChild(txt('かんじ'));
    const rp = createTreeElement('rp');
    rp.appendChild(txt('()'));
    ruby.appendChild(rt);
    ruby.appendChild(rp);

    for (const [tag, attrs, content] of [
      ['head', {}, 'HeadTitle'],
      ['style', {}, '.a{}'],
      ['noscript', {}, 'NoScript'],
      ['template', {}, 'TemplateTxt'],
      ['script', {}, 'window.evil=1'],
      ['div', { hidden: '' }, '隐藏段'],
      ['span', { 'aria-hidden': 'true' }, '读屏隐藏']
    ]) {
      const el = createTreeElement(tag, attrs);
      el.appendChild(txt(content));
      root.appendChild(el);
    }
    root.appendChild(p1);
    root.appendChild(ruby);

    attachDoc(root);
    const indexWalker = EpubAnchor.buildTextIndex(root);
    assert.equal(indexWalker.text, '可见正文汉字');

    // 无 createTreeWalker 时安全退化为整块 textContent，不抛出异常
    attachDoc(root, { noTreeWalker: true });
    const indexFallback = EpubAnchor.buildTextIndex(root);
    assert.deepEqual(indexFallback.nodes, []);
    assert.ok(indexFallback.text.includes('可见正文') && indexFallback.totalLength === root.textContent.length);
  });

  test.it('元素边界点位（含 offset === childNodes.length 与文末跳过节点回落 totalLength）', () => {
    const txt = (s) => {
      const t = createTreeText(s);
      t.data = s;
      return t;
    };
    const t1 = txt('第一段');
    const t2 = txt('第二段');
    const tSkip = txt('文末注释');
    const p1 = createTreeElement('p');
    p1.appendChild(t1);
    const p2 = createTreeElement('p');
    p2.appendChild(t2);
    const rtEnd = createTreeElement('rt');
    rtEnd.appendChild(tSkip);
    const sec = createTreeElement('section');
    sec.appendChild(p1);
    sec.appendChild(p2);
    sec.appendChild(rtEnd);

    const contains = (el, target) => {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    };
    p1.contains = (t) => contains(p1, t);
    p2.contains = (t) => contains(p2, t);
    sec.contains = (t) => contains(sec, t);

    const order = [sec, p1, t1, p2, t2, rtEnd, tSkip];
    const cmp = (node) => (other) => {
      if (node.contains && node.contains(other)) return 20;
      return order.indexOf(node) < order.indexOf(other) ? 4 : 2;
    };
    [p1, p2, rtEnd, tSkip].forEach((n) => { n.compareDocumentPosition = cmp(n); });

    const index = {
      nodes: [t1, t2],
      starts: [0, 3],
      totalLength: 6,
      text: '第一段第二段'
    };

    // sec offset=0 -> p1 -> 0；sec offset=2 (超过 p2 末尾落在 rtEnd 处) -> 6
    assert.deepEqual(
      EpubAnchor.rangeToOffset(index, { startContainer: sec, startOffset: 0, endContainer: p2, endOffset: 1 }),
      { o: 0, e: 6 }
    );
    assert.deepEqual(
      EpubAnchor.rangeToOffset(index, { startContainer: t2, startOffset: 0, endContainer: rtEnd, endOffset: 1 }),
      { o: 3, e: 6 }
    );
    assert.deepEqual(
      EpubAnchor.rangeToOffset(index, { startContainer: sec, startOffset: 3, endContainer: sec, endOffset: 3 }),
      { o: 6, e: 6 }
    );
  });

  test.it('findFirstVisibleOffset 跳过块首折叠空白，且划词落入跳过节点 <rt> 时回退邻近有效偏移', () => {
    const mk = (s) => {
      const t = createTreeText(s);
      t.data = s;
      return t;
    };
    const tLead = mk('\n  ');
    const tWord1 = mk('汉字');
    const tRt = mk('かんじ');
    const tWord2 = mk('正文');
    const rtEl = createTreeElement('rt');
    rtEl.appendChild(tRt);
    const sec = createTreeElement('section');
    [tLead, tWord1, rtEl, tWord2].forEach((c) => sec.appendChild(c));

    const index = { nodes: [tLead, tWord1, tWord2], starts: [0, 3, 5], totalLength: 7, text: '\n  汉字正文' };
    const order = [sec, tLead, tWord1, rtEl, tRt, tWord2];
    [rtEl, tRt].forEach((n) => {
      n.compareDocumentPosition = (other) => (order.indexOf(n) < order.indexOf(other) ? 4 : 2);
    });

    assert.equal(EpubAnchor.findFirstVisibleOffset(index, 0, 7), 3);
    assert.deepEqual(
      EpubAnchor.rangeToOffset(index, { startContainer: tWord1, startOffset: 0, endContainer: tRt, endOffset: 2 }),
      { o: 3, e: 5 }
    );
  });

  test.it('capturePageStart 与 _firstVisibleOffsetInTextNode 覆盖纯 O(log N) 二分 4 种布局与章首短路', () => {
    const container = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) };
    const { root, doc } = makeTextTree(['0123456789', 'abcdefghij']);
    const index = EpubAnchor.buildTextIndex(root);

    // 4 种 (mode × isVertical) 下的节点二分 + 单字二分查找（已经 GATE-1 消融移除易偏航的 caretRangeFromPoint 快路径）
    const modes = [
      { mode: 'paginated', isVertical: false, rectForChar: (i) => ({ left: -30 + i * 10, top: 50, right: -20 + i * 10, bottom: 70, width: 10, height: 20 }), expected: 3 },
      { mode: 'scrolled', isVertical: false, rectForChar: (i) => ({ left: 20, top: -30 + i * 10, right: 80, bottom: -20 + i * 10, width: 60, height: 10 }), expected: 3 },
      { mode: 'paginated', isVertical: true, rectForChar: (i) => ({ left: 760, top: -30 + i * 10, right: 780, bottom: -20 + i * 10, width: 20, height: 10 }), expected: 3 },
      { mode: 'scrolled', isVertical: true, rectForChar: (i) => ({ left: 820 - i * 10, top: 20, right: 830 - i * 10, bottom: 40, width: 10, height: 20 }), expected: 3 }
    ];
    for (const tc of modes) {
      const { root: r2, doc: d2, textNodes: t2 } = makeTextTree(['0123456789'], {
        getRect(range) {
          if (range._node === t2[0] && range.startOffset === 0 && range.endOffset === 10) {
            return { left: 10, top: 10, right: 790, bottom: 590, width: 780, height: 580 };
          }
          return tc.rectForChar(range.startOffset);
        }
      });
      const idx2 = EpubAnchor.buildTextIndex(r2);
      const startOff = EpubAnchor.capturePageStart(d2, container, idx2, tc.mode, { isVertical: tc.isVertical });
      assert.equal(startOff, tc.expected, `${tc.mode} vertical=${tc.isVertical} 二分起点定位`);
    }

    // parse 剥离去重后缀 #2；章首短路与纯二分不受失真 caretRangeFromPoint 干扰
    assert.deepEqual(EpubAnchor.parse('r:4:10:25#2'), { type: 'range', s: 4, o: 10, e: 25 });
    const foreignNode = { nodeType: 3, data: 'next chapter text', parentNode: null };
    const { root: r3, doc: d3 } = makeTextTree(['hello'], {
      caretRangeFromPoint: () => ({
        startContainer: foreignNode,
        startOffset: 0,
        endContainer: foreignNode,
        endOffset: 0,
        getBoundingClientRect: () => ({ left: 50, top: 50, right: 60, bottom: 70 })
      })
    });
    const idx3 = EpubAnchor.buildTextIndex(r3);
    assert.equal(EpubAnchor.capturePageStart(d3, container, idx3, 'scrolled'), 0, '异章 caret 命中不得被当作本章末尾');
    assert.equal(EpubAnchor.capturePageStart(doc, container, index, 'paginated', { atChapterStart: true }), 0, '章节首页 atChapterStart 短路返回 0');
  });

  test.it('capturePageStart 无视失真 caret 猜点直接二分精准落位；capturePageEnd 覆盖 4 布局与章末短路', () => {
    const container = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) };
    const { root, doc, textNodes } = makeTextTree(['0123456789'], {
      caretRangeFromPoint: () => ({
        startContainer: textNodes[0],
        startOffset: 7,
        endContainer: textNodes[0],
        endOffset: 7,
        // 模拟中线/深页漂移（left=420 远离起角）
        getBoundingClientRect: () => ({ left: 420, top: 20, right: 430, bottom: 40, width: 10, height: 20 })
      }),
      getRect(range) {
        if (range._node === textNodes[0] && range.startOffset === 0 && range.endOffset === 10) {
          return { left: 10, top: 10, right: 790, bottom: 590, width: 780, height: 580 };
        }
        return { left: -20 + range.startOffset * 10, top: 10, right: -10 + range.startOffset * 10, bottom: 30, width: 10, height: 20 };
      }
    });
    const idx = EpubAnchor.buildTextIndex(root);
    assert.equal(EpubAnchor.capturePageStart(doc, container, idx, 'paginated'), 2, '偏离起角的行中 caret 命中应被拒绝并由二分精确落回 offset=2');

    // capturePageEnd: atChapterEnd 短路 + 4 种布局下末可见字右闭界
    assert.equal(EpubAnchor.capturePageEnd(doc, container, idx, 'paginated', { atChapterEnd: true }), 10);
    const endModes = [
      { mode: 'paginated', isVertical: false, rectForChar: (i) => ({ left: 740 + i * 10, top: 20, right: 750 + i * 10, bottom: 40, width: 10, height: 20 }), expected: 6 },
      { mode: 'scrolled', isVertical: false, rectForChar: (i) => ({ left: 20, top: 540 + i * 10, right: 80, bottom: 550 + i * 10, width: 60, height: 10 }), expected: 6 },
      { mode: 'paginated', isVertical: true, rectForChar: (i) => ({ left: 760, top: 540 + i * 10, right: 780, bottom: 550 + i * 10, width: 20, height: 10 }), expected: 6 },
      { mode: 'scrolled', isVertical: true, rectForChar: (i) => ({ left: 50 - i * 10, top: 20, right: 60 - i * 10, bottom: 40, width: 10, height: 20 }), expected: 6 }
    ];
    for (const tc of endModes) {
      const { root: rE, doc: dE, textNodes: tE } = makeTextTree(['0123456789'], {
        getRect(range) {
          if (range._node === tE[0] && range.startOffset === 0 && range.endOffset === 10) {
            return { left: 10, top: 10, right: 790, bottom: 590, width: 780, height: 580 };
          }
          return tc.rectForChar(range.startOffset);
        }
      });
      const idxE = EpubAnchor.buildTextIndex(rE);
      assert.equal(EpubAnchor.capturePageEnd(dE, container, idxE, tc.mode, { isVertical: tc.isVertical }), tc.expected, `${tc.mode} vertical=${tc.isVertical} 末可见字符偏移`);
    }
  });

  test.it('v3.10.0 回归：display:none 退化 0x0 节点不得破坏 capturePageStart 二分单调性', () => {
    const container = { getBoundingClientRect: () => ({ left: 40, top: 24, right: 800, bottom: 600, width: 760, height: 576 }) };
    const { root, doc, textNodes } = makeTextTree(['visible-page-text', 'hidden-tail-text', 'after-page-text'], {
      getRect(range) {
        if (range._node === textNodes[0]) return { left: 50, top: 40, right: 300, bottom: 64, width: 250, height: 24 };
        if (range._node === textNodes[1]) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        return { left: 900, top: 40, right: 1100, bottom: 64, width: 200, height: 24 };
      }
    });
    const idx = EpubAnchor.buildTextIndex(root);
    assert.equal(EpubAnchor.capturePageStart(doc, container, idx, 'paginated'), 0, '0x0 隐藏节点应被跳过，不得误判为视口之前跳至章尾');
  });

  test.it('T15(P1-7): _resolvePointToOffset uses O(log N) binary search, handles pos===0, detached node (pos&1), and MockDomNode fallback', () => {
    const N = 256;
    const sec = createTreeElement('section');
    const nodes = [];
    const starts = [];
    const nodeToIdx = new Map();
    const elements = [];
    let total = 0;
    for (let i = 0; i < N; i++) {
      const p = createTreeElement('p');
      const tn = createTreeText(`w${i}_`);
      tn.data = `w${i}_`;
      p.appendChild(tn);
      sec.appendChild(p);
      elements.push(p);
      nodeToIdx.set(tn, i);
      nodes.push(tn);
      starts.push(total);
      total += tn.data.length;
    }
    const index = { nodes, starts, nodeToIdx, totalLength: total, text: nodes.map((n) => n.data).join('') };

    // 1. O(log N) compareDocumentPosition 二分：定位第 200 个段落，比较次数应远小于 N（<= 16 次）
    const targetP = elements[200];
    let cmpCalls = 0;
    targetP.compareDocumentPosition = (other) => {
      cmpCalls++;
      const idx = nodeToIdx.get(other);
      if (idx === undefined) return 1 | 4; // DISCONNECTED + FOLLOWING
      if (idx === 200) return 20; // FOLLOWING | CONTAINED_BY
      return 200 < idx ? 4 : 2;
    };
    const resMid = EpubAnchor.rangeToOffset(index, {
      startContainer: sec,
      startOffset: 200,
      endContainer: sec,
      endOffset: 200
    });
    assert.deepEqual(resMid, { o: starts[200], e: starts[200] });
    assert.ok(cmpCalls <= 20, `O(log N) 二分应仅调用 <=20 次 compareDocumentPosition，实际 ${cmpCalls} 次`);

    // 2. 精确匹配文本节点 (compareDocumentPosition === 0) 不得跳过该节点
    const p0 = elements[0];
    const t0 = nodes[0];
    const exactIndex = { nodes, starts, totalLength: total, text: index.text }; // 故意不传 nodeToIdx 验证二分 pos===0 分支
    t0.compareDocumentPosition = (other) => {
      if (other === t0) return 0;
      const idx = nodes.indexOf(other);
      return idx > 0 ? 4 : 2;
    };
    assert.deepEqual(
      EpubAnchor.rangeToOffset(exactIndex, { startContainer: p0, startOffset: 0, endContainer: p0, endOffset: 0 }),
      { o: 0, e: 0 },
      'compareDocumentPosition === 0 精确命中文本节点时不得偏移跳过'
    );

    // 3. 游离节点 (DISCONNECTED bit 1 并置 FOLLOWING bit 4) 必须返回 null
    const detached = createTreeElement('span');
    detached.compareDocumentPosition = () => (1 | 4); // W3C 规范允许 1|4 并置
    assert.equal(
      EpubAnchor.rangeToOffset(index, { startContainer: detached, startOffset: 0, endContainer: detached, endOffset: 0 }),
      null,
      '游离节点 (pos & 1) 必须返回 null 而非伪偏移'
    );

    // 4. MockDomNode 无 compareDocumentPosition 时线性回退仍精确工作
    const plainP = elements[10];
    assert.equal(typeof plainP.compareDocumentPosition, 'undefined');
    assert.deepEqual(
      EpubAnchor.rangeToOffset(index, { startContainer: sec, startOffset: 10, endContainer: sec, endOffset: 10 }),
      { o: starts[10], e: starts[10] },
      '无 compareDocumentPosition 的 MockDomNode 应走线性回退精确命中'
    );
  });

  test.it('T19: _firstVisibleOffsetInTextNode 与 _lastVisibleOffsetInTextNode 覆盖 8 步空白探测与长空白段跨越全部分支', () => {
    const container = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) };
    const zeroRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const beforeRect = { left: -40, top: 20, right: -20, bottom: 40, width: 20, height: 20 };
    const visibleRect = (x = 100) => ({ left: x, top: 20, right: x + 10, bottom: 40, width: 10, height: 20 });
    const afterRect = { left: 900, top: 20, right: 920, bottom: 40, width: 20, height: 20 };

    const runSingleNode = (str, charRectFn) => {
      const { root, doc, textNodes } = makeTextTree([str], {
        getRect(range) {
          if (range._node === textNodes[0] && range.startOffset === 0 && range.endOffset === str.length) {
            return { left: 10, top: 10, right: 790, bottom: 590, width: 780, height: 580 };
          }
          const idx = range.startOffset;
          if (/\s/.test(str[idx])) return zeroRect;
          return charRectFn(idx);
        }
      });
      const idx = EpubAnchor.buildTextIndex(root);
      return {
        start: EpubAnchor.capturePageStart(doc, container, idx, 'paginated'),
        end: EpubAnchor.capturePageEnd(doc, container, idx, 'paginated')
      };
    };

    // 1. 8 步就近探测：capturePageStart 右探命中（mid=5 空白 -> mid+1=6 'b'）与左探命中（mid=5 空白 -> mid-2=3 'd'）
    assert.equal(
      runSingleNode('aaa   bcdef', (i) => (i < 6 ? beforeRect : visibleRect(20 + i * 10))).start,
      6,
      'capturePageStart 8 步右探应精准定位到首个可见非空字符'
    );
    assert.equal(
      runSingleNode('abcd     ef', (i) => (i < 2 ? beforeRect : visibleRect(20 + i * 10))).start,
      2,
      'capturePageStart 8 步左探应不丢失左侧可见文本'
    );

    // 2. 长连续空白段跨越（±8 全为空白）— capturePageStart 4 个子分支
    const longGap = ' '.repeat(24);
    const gapText = 'ABCD' + longGap + 'EFGH'; // len=32, mid=15, leftIdx=3, rightIdx=28
    assert.equal(
      runSingleNode(gapText, (i) => (i < 2 ? beforeRect : visibleRect(20 + i * 10))).start,
      2,
      '长空白段左侧已有可见字符 (leftPos===0) 时应向左收敛而非盲目右移'
    );
    assert.equal(
      runSingleNode(gapText, (i) => (i === 0 ? visibleRect(20) : afterRect)).start,
      0,
      '长空白段左侧已在视口之后 (leftPos>0) 时应继续向左收缩'
    );
    assert.equal(
      runSingleNode(gapText, (i) => (i < 29 ? beforeRect : visibleRect(20 + (i - 28) * 10))).start,
      29,
      '长空白段左侧仍在视口之前 (leftPos<0) 时应跨越空白跳至 rightIdx'
    );
    assert.equal(
      runSingleNode(longGap + 'EFGH', (i) => visibleRect(20 + (i - 24) * 10)).start,
      24,
      '前缀全空白 (leftIdx < lo) 时应跨越空白跳至首个正文字符'
    );

    // 3. 8 步就近探测：capturePageEnd 左探命中与右探命中
    assert.equal(
      runSingleNode('abcd   efgh', (i) => (i <= 3 ? visibleRect(20 + i * 10) : afterRect)).end,
      4,
      'capturePageEnd 8 步左探应精准返回末可见字符后偏移'
    );
    assert.equal(
      runSingleNode('ab     cdef', (i) => (i <= 8 ? visibleRect(20 + i * 10) : afterRect)).end,
      9,
      'capturePageEnd 8 步右探应向右找到可见字符并继续收敛'
    );

    // 4. 长连续空白段跨越（±8 全为空白）— capturePageEnd 4 个子分支
    assert.equal(
      runSingleNode(gapText, (i) => (i <= 29 ? visibleRect(20 + i * 10) : afterRect)).end,
      30,
      '长空白段右侧仍在视口内 (rightPos===0) 时应向右扩展末可见字符'
    );
    assert.equal(
      runSingleNode(gapText, (i) => (i <= 29 ? beforeRect : (i === 30 ? visibleRect(20) : afterRect))).end,
      31,
      '长空白段右侧仍在视口之前 (rightPos<0) 时应向右越过空白找可见字符'
    );
    assert.equal(
      runSingleNode(gapText, (i) => (i <= 1 ? visibleRect(20 + i * 10) : afterRect)).end,
      2,
      '长空白段右侧已超出视口 (rightPos>0) 时应向左收缩至 leftIdx'
    );
    assert.equal(
      runSingleNode('ABCD' + longGap, (i) => visibleRect(20 + i * 10)).end,
      4,
      '后缀全空白 (rightIdx > hi) 时应收缩至左侧正文末尾'
    );

    // 5. 纯图页回退（lastBeforeIdx >= 0）与 capturePageEnd 跳过中间 0x0 隐藏文本节点
    const { root: imgPageRoot, doc: imgPageDoc, textNodes: imgNodes } = makeTextTree(['prev-para', 'next-para'], {
      getRect(range) {
        return range._node === imgNodes[0] ? beforeRect : afterRect;
      }
    });
    const imgIdx = EpubAnchor.buildTextIndex(imgPageRoot);
    assert.equal(EpubAnchor.capturePageStart(imgPageDoc, container, imgIdx, 'paginated'), 9);
    assert.equal(EpubAnchor.capturePageEnd(imgPageDoc, container, imgIdx, 'paginated'), 9);

    const { root: hideRoot, doc: hideDoc, textNodes: hideNodes } = makeTextTree(['vis-head', 'hidden-mid', 'after-tail'], {
      getRect(range) {
        if (range._node === hideNodes[0]) return visibleRect(40);
        if (range._node === hideNodes[1]) return zeroRect;
        return afterRect;
      }
    });
    const hideIdx = EpubAnchor.buildTextIndex(hideRoot);
    assert.equal(EpubAnchor.capturePageEnd(hideDoc, container, hideIdx, 'paginated'), 8);
  });
});
