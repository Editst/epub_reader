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
});
