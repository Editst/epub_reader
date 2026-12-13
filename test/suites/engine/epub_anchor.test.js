'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWindowScript } = require('../../helpers/browser_env');
loadWindowScript(path.resolve('src/engine/epub-anchor.js'));
const EpubAnchor = global.EpubAnchor;

function makeTextTree(chunks) {
  const root = { nodeType: 1, children: [] };
  const textNodes = chunks.map((txt) => ({
    nodeType: 3,
    data: txt,
    textContent: txt,
    parentNode: root
  }));
  root.children = textNodes;

  const doc = {
    createTreeWalker() {
      let i = -1;
      return {
        currentNode: null,
        nextNode() {
          i++;
          if (i >= textNodes.length) return null;
          this.currentNode = textNodes[i];
          return this.currentNode;
        }
      };
    },
    createRange() {
      return {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(n, o) { this.startContainer = n; this.startOffset = o; },
        setEnd(n, o) { this.endContainer = n; this.endOffset = o; }
      };
    }
  };
  root.ownerDocument = doc;
  return { root, doc, textNodes };
}

test.describe('EpubAnchor DOM 唯一坐标与 W3C 自愈契约', () => {
  test.it('encodePoint / encodeRange / parse 编解码一致且校验非法输入', () => {
    assert.equal(EpubAnchor.encodePoint(2, 145), 'p:2:145');
    assert.equal(EpubAnchor.encodeRange(3, 10, 42), 'r:3:10:42');
    assert.deepEqual(EpubAnchor.parse('p:2:145'), { type: 'point', s: 2, o: 145 });
    assert.deepEqual(EpubAnchor.parse('r:3:10:42'), { type: 'range', s: 3, o: 10, e: 42 });
    assert.equal(EpubAnchor.parse('epubcfi(/6/4!)'), null);
    assert.equal(EpubAnchor.parse('r:1:20:10'), null);
  });

  test.it('buildTextIndex / offsetToRange / rangeToOffset 精确往返', () => {
    const { root, doc } = makeTextTree(['第一章 ', '你好世界，', '这是一段测试文本。']);
    const index = EpubAnchor.buildTextIndex(root);
    assert.equal(index.text, '第一章 你好世界，这是一段测试文本。');
    assert.equal(index.totalLength, 18);

    const range = EpubAnchor.offsetToRange(doc, index, 4, 13);
    assert.equal(range.startContainer.data, '你好世界，');
    assert.equal(range.startOffset, 0);
    assert.equal(range.endContainer.data, '这是一段测试文本。');
    assert.equal(range.endOffset, 4);

    assert.deepEqual(EpubAnchor.rangeToOffset(index, range), { o: 4, e: 13 });
  });

  test.it('resolveWithQuote 快路径命中并在偏移漂移时凭 prefix/suffix 在重复短语中精准自愈', () => {
    const { root } = makeTextTree([
      '序言：目标短语出现一次。',
      '中间插播了二十个新增字符用于制造全局偏移漂移！',
      '正文：目标短语出现在这里，紧随其后的唯一后缀。'
    ]);
    const index = EpubAnchor.buildTextIndex(root);
    const secondStart = index.text.lastIndexOf('目标短语');
    const quote = EpubAnchor.extractQuote(index, secondStart, secondStart + 4, 10);

    // 1. 精确快路径
    const exact = EpubAnchor.resolveWithQuote(index, {
      o: secondStart,
      e: secondStart + 4,
      ...quote
    });
    assert.deepEqual(exact, { o: secondStart, e: secondStart + 4, repaired: false });

    // 2. 传入漂移后的错误偏移，应匹配第二处而非第一处
    const healed = EpubAnchor.resolveWithQuote(index, {
      o: 0,
      e: 4,
      ...quote
    });
    assert.deepEqual(healed, { o: secondStart, e: secondStart + 4, repaired: true });
  });

  test.it('findNthOccurrence 大小写不敏感查找第 n 次出现', () => {
    const { root } = makeTextTree(['Hello C++ world, ', 'learn c++ today, ', 'C++ rocks.']);
    const index = EpubAnchor.buildTextIndex(root);
    const occ1 = EpubAnchor.findNthOccurrence(index, 'c++', 1);
    assert.ok(occ1);
    assert.equal(index.text.slice(occ1.o, occ1.e), 'c++');
    assert.equal(EpubAnchor.findNthOccurrence(index, 'C++', 3), null);
  });

  test.it('buildTextIndex 过滤 script/style/noscript/template/rt/rp 及 hidden/aria-hidden 不可见节点', () => {
    const makeEl = (tag, attrs = {}, children = []) => {
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: [],
        children: [],
        parentNode: null,
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
        hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
        appendChild(c) { c.parentNode = el; el.childNodes.push(c); el.children.push(c); }
      };
      for (const c of children) el.appendChild(c);
      return el;
    };
    const makeTxt = (data) => ({ nodeType: 3, data, textContent: data, parentNode: null });
    const root = makeEl('div');
    const p1 = makeEl('p', {}, [makeTxt('可见正文')]);
    const ruby = makeEl('ruby', {}, [makeTxt('汉字'), makeEl('rt', {}, [makeTxt('拼音注音')])]);
    const hiddenEl = makeEl('div', { hidden: '' }, [makeTxt('隐藏段落')]);
    const ariaHidden = makeEl('span', { 'aria-hidden': 'true' }, [makeTxt('读屏隐藏')]);
    const scriptEl = makeEl('script', {}, [makeTxt('window.evil=1')]);
    root.appendChild(p1);
    root.appendChild(ruby);
    root.appendChild(hiddenEl);
    root.appendChild(ariaHidden);
    root.appendChild(scriptEl);
    root.ownerDocument = {
      createTreeWalker(target, _what, filter) {
        const list = [];
        const walk = (n) => {
          if (n.nodeType === 3) {
            if (!filter || filter.acceptNode(n) === 1) list.push(n);
            return;
          }
          if (n.nodeType === 1 && filter && filter.acceptNode(n) === 2) return;
          for (const c of n.childNodes) walk(c);
        };
        walk(target);
        let i = -1;
        return {
          currentNode: null,
          nextNode() { i++; this.currentNode = list[i] || null; return this.currentNode; }
        };
      }
    };

    const index = EpubAnchor.buildTextIndex(root);
    assert.equal(index.text, '可见正文汉字');
  });

  test.it('encodePoint / encodeRange 拒绝 NaN 并对齐整数坐标，不产出 p:NaN:0', () => {
    assert.equal(EpubAnchor.encodePoint(NaN, -5), 'p:0:0');
    assert.equal(EpubAnchor.encodeRange(Number('bad'), 3.9, 1.2), 'r:0:3:3');
  });

  test.it('_resolvePointToOffset 元素边界点位命中后代文本节点而非误归零', () => {
    const makeEl = (tag, children = []) => {
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: [],
        children: [],
        parentNode: null,
        getAttribute() { return null; },
        hasAttribute() { return false; },
        appendChild(c) { c.parentNode = el; el.childNodes.push(c); el.children.push(c); },
        contains(target) {
          let cur = target;
          while (cur) {
            if (cur === el) return true;
            cur = cur.parentNode;
          }
          return false;
        }
      };
      for (const c of children) el.appendChild(c);
      return el;
    };
    const makeTxt = (data) => ({ nodeType: 3, data, textContent: data, parentNode: null });
    const t1 = makeTxt('第一段');
    const t2 = makeTxt('第二段');
    const p1 = makeEl('p', [t1]);
    const p2 = makeEl('p', [t2]);
    const sec = makeEl('section', [p1, p2]);
    const root = makeEl('div', [sec]);

    const order = [root, sec, p1, t1, p2, t2];
    const index = {
      nodes: [t1, t2],
      starts: [0, 3],
      totalLength: 6,
      text: '第一段第二段'
    };
    p1.compareDocumentPosition = (other) => (p1.contains(other) ? 20 : (order.indexOf(p1) < order.indexOf(other) ? 4 : 2));
    p2.compareDocumentPosition = (other) => (p2.contains(other) ? 20 : (order.indexOf(p2) < order.indexOf(other) ? 4 : 2));
    const range = {
      startContainer: sec,
      startOffset: 0,
      endContainer: p2,
      endOffset: 1
    };
    const res = EpubAnchor.rangeToOffset(index, range);
    assert.deepEqual(res, { o: 0, e: 6 });
  });

  test.it('findNthOccurrence 支持 \\u00a0 不间断空格归一化与 resolveWithQuote 跨空白自愈', () => {
    const { root } = makeTextTree(['Hello\u00a0world, say   hello  world!']);
    const index = EpubAnchor.buildTextIndex(root);
    const occ0 = EpubAnchor.findNthOccurrence(index, 'hello world', 0);
    assert.ok(occ0);
    assert.equal(occ0.o, 0);
    const healed = EpubAnchor.resolveWithQuote(index, {
      o: 999,
      e: 1005,
      text: 'hello world',
      prefix: 'say ',
      suffix: '!'
    });
    assert.ok(healed && healed.repaired === true);
    assert.ok(healed.o > 10);
  });

  test.it('findFirstVisibleOffset 跳过块首折叠空白，且划词落入跳过节点 <rt> 时回退邻近有效偏移', () => {
    const makeEl = (tag, attrs = {}, children = []) => {
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: [],
        children: [],
        parentNode: null,
        getAttribute(n) { return attrs[n] ?? null; },
        hasAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n); },
        appendChild(c) { c.parentNode = el; el.childNodes.push(c); el.children.push(c); }
      };
      for (const c of children) el.appendChild(c);
      return el;
    };
    const makeTxt = (data) => ({ nodeType: 3, data, textContent: data, parentNode: null });
    const tLead = makeTxt('\n  ');
    const tWord1 = makeTxt('汉字');
    const tRt = makeTxt('かんじ');
    const tWord2 = makeTxt('正文');
    const rtEl = makeEl('rt', {}, [tRt]);
    const sec = makeEl('section', {}, [tLead, tWord1, rtEl, tWord2]);
    const index = {
      nodes: [tLead, tWord1, tWord2],
      starts: [0, 3, 5],
      totalLength: 7,
      text: '\n  汉字正文'
    };
    const order = [sec, tLead, tWord1, rtEl, tRt, tWord2];
    const addCmp = (node) => {
      node.compareDocumentPosition = (other) => (order.indexOf(node) < order.indexOf(other) ? 4 : 2);
    };
    [rtEl, tRt].forEach(addCmp);

    assert.equal(EpubAnchor.findFirstVisibleOffset(index, 0, 7), 3, '应跳过块首折叠空白 \\n  ');
    const rangeInRt = {
      startContainer: tWord1,
      startOffset: 0,
      endContainer: tRt,
      endOffset: 2
    };
    const res = EpubAnchor.rangeToOffset(index, rangeInRt);
    assert.deepEqual(res, { o: 3, e: 5 }, '终点在 <rt> 内时应回落至紧随其后的有效正文起点而非 null');
  });
});
