'use strict';

require('../../helpers/test_bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createImageViewerHarness, createMockRenderer } = require('../../helpers/reader_mocks');

test.describe('ImageViewer 图片预览模块', () => {
  test.it('init 重复调用不叠加顶层监听，切换 renderer 解绑旧 image-click 监听', () => {
    const { ImageViewer, document } = createImageViewerHarness();
    const count = (el, type) => (el.listeners.get(type) || []).length;

    ImageViewer.init();
    ImageViewer.init();
    assert.equal(count(document.getElementById('image-viewer-close'), 'click'), 1);
    assert.equal(count(document.getElementById('image-viewer'), 'click'), 1);
    assert.equal(count(document.getElementById('image-viewer-container'), 'wheel'), 1);
    assert.equal(count(document.getElementById('img-zoom-in'), 'click'), 1);
    assert.equal(count(document.getElementById('img-zoom-out'), 'click'), 1);
    assert.equal(count(document.getElementById('img-zoom-reset'), 'click'), 1);

    const r1 = createMockRenderer();
    const r2 = createMockRenderer();
    ImageViewer.mount({ renderer: r1 });
    r1.emit('image-click', { src: 'blob:img-1' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), false);
    assert.equal(document.getElementById('image-viewer-img').src, 'blob:img-1');

    ImageViewer.close();
    ImageViewer.mount({ renderer: r2 });
    r1.emit('image-click', { src: 'blob:stale-img' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), true);

    r2.emit('image-click', { src: 'blob:img-2' });
    assert.equal(document.getElementById('image-viewer').classList.contains('is-hidden'), false);
    assert.equal(document.getElementById('image-viewer-img').src, 'blob:img-2');
  });

  test.it('[0.2, 8] 缩放边界、dblclick 1x/2x 切换与 close removeAttribute("src")', () => {
    const { ImageViewer, document } = createImageViewerHarness();
    const img = document.getElementById('image-viewer-img');
    const container = document.getElementById('image-viewer-container');
    let removedAttr = null;
    const origRemoveAttr = img.removeAttribute.bind(img);
    img.removeAttribute = (name) => {
      removedAttr = name;
      return origRemoveAttr(name);
    };

    ImageViewer.init();
    ImageViewer.open('blob:pic.png');
    assert.equal(ImageViewer.scale, 1);

    ImageViewer.zoom(100);
    assert.equal(ImageViewer.scale, 8, '最大缩放不得超过 8');
    ImageViewer.zoom(-100);
    assert.equal(ImageViewer.scale, 0.2, '最小缩放不得低于 0.2');

    ImageViewer.resetTransform();
    assert.equal(ImageViewer.scale, 1);
    container.dispatch('dblclick');
    assert.equal(ImageViewer.scale, 2);
    container.dispatch('dblclick');
    assert.equal(ImageViewer.scale, 1);

    ImageViewer.close();
    assert.equal(removedAttr, 'src', 'close 应 removeAttribute("src") 而非赋值空串');
    ImageViewer.unmount();
  });

  test.it('拖拽平移临时关闭 transition、位移 > 4px 抑制关闭、Escape/unmount 清理监听', () => {
    const origPointerEvent = global.PointerEvent;
    global.PointerEvent = undefined;
    try {
      const { ImageViewer, document } = createImageViewerHarness();
      ImageViewer.init();
      ImageViewer.open('blob:test.png');

      const overlay = document.getElementById('image-viewer');
      const container = document.getElementById('image-viewer-container');
      const img = document.getElementById('image-viewer-img');

      container.dispatch('mousedown', { button: 0, clientX: 10, clientY: 10 });
      assert.equal(ImageViewer.isDragging, true);
      assert.equal(img.style.transition, 'none', '拖拽开始应关闭 CSS transition');

      document.dispatchEvent('mousemove', { clientX: 30, clientY: 30 });
      assert.equal(ImageViewer.translateX, 20);
      assert.equal(ImageViewer.translateY, 20);
      document.dispatchEvent('mouseup', {});
      assert.equal(ImageViewer.isDragging, false);
      assert.equal(img.style.transition, 'transform 0.2s ease');

      overlay.dispatch('click', { target: container });
      assert.equal(overlay.classList.contains('is-hidden'), false, '拖拽位移 > 4px 后应抑制 click 关闭');

      overlay.dispatch('click', { target: overlay });
      assert.equal(overlay.classList.contains('is-hidden'), true);

      // 拖拽中途经原生 <dialog> cancel 关闭应立即清理 document 监听并重置 isDragging（无重复 Escape keydown）
      ImageViewer.open('blob:test2.png');
      container.dispatch('mousedown', { button: 0, clientX: 50, clientY: 50 });
      document.dispatchEvent('keydown', { key: 'Escape' });
      assert.equal(overlay.classList.contains('is-hidden'), false, '不再注册重复 document Escape 监听，交由 <dialog> cancel 关闭');
      overlay.dispatch('cancel', { preventDefault() {} });
      assert.equal(overlay.classList.contains('is-hidden'), true);
      assert.equal(ImageViewer.isDragging, false);
      const txBefore = ImageViewer.translateX;
      document.dispatchEvent('mousemove', { clientX: 200, clientY: 200 });
      assert.equal(ImageViewer.translateX, txBefore);

      // unmount 重置状态并解绑 keydown
      ImageViewer.open('blob:test3.png');
      ImageViewer.isDragging = true;
      ImageViewer.unmount();
      assert.equal(ImageViewer.isDragging, false);
      assert.equal(overlay.classList.contains('is-hidden'), true);
    } finally {
      global.PointerEvent = origPointerEvent;
    }
  });

  test.it('PointerEvent 环境下拖拽超过阈值才触发 setPointerCapture，单击图片不误关窗', () => {
    const { ImageViewer, document } = createImageViewerHarness({ PointerEvent: function () {} });
      const container = document.getElementById('image-viewer-container');
      const captured = [];
      const released = [];
      container.setPointerCapture = (id) => captured.push(id);
      container.releasePointerCapture = (id) => released.push(id);

      ImageViewer.init();
      ImageViewer.open('blob:ptr.png');
      // 仅按下未拖动时不捕获指针，避免单击重定向 target 触发误关窗
      container.dispatch('pointerdown', { button: 0, pointerId: 42, clientX: 10, clientY: 10 });
      assert.deepEqual(captured, []);

      document.dispatchEvent('pointermove', { clientX: 25, clientY: 15 });
      assert.deepEqual(captured, [42]);
      assert.equal(ImageViewer.translateX, 15);
      document.dispatchEvent('pointerup', {});
      assert.deepEqual(released, [42]);
      assert.equal(ImageViewer.isDragging, false);
  });

  test.it('滚轮缩放以光标为锚点修正平移坐标，且 close 取消未触发的 load 监听', () => {
    const { ImageViewer, document } = createImageViewerHarness();
    ImageViewer.init();
    const container = document.getElementById('image-viewer-container');
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });

    ImageViewer.open('blob:anchor-img');
    // 在容器中心右侧 200px、下方 100px 处放大
    container.dispatch('wheel', { deltaY: -100, clientX: 600, clientY: 400, preventDefault() {} });
    assert.ok(Math.abs(ImageViewer.scale - 1.15) < 1e-6);
    assert.ok(ImageViewer.translateX < 0, `光标在中心右侧放大时 translateX 应向左补偿: ${ImageViewer.translateX}`);
    assert.ok(ImageViewer.translateY < 0, `光标在中心下方放大时 translateY 应向上补偿: ${ImageViewer.translateY}`);

    // 验证乘法缩放：连续放大后按等比倍率递增而非线性加减
    const beforeMult = ImageViewer.scale;
    container.dispatch('wheel', { deltaY: -100, clientX: 400, clientY: 300, preventDefault() {} });
    assert.ok(Math.abs(ImageViewer.scale - Math.round(beforeMult * 1.15 * 1000) / 1000) < 1e-6);

    ImageViewer.close();
    assert.equal(ImageViewer._imgLoadAbort, null, 'close 应清理 _imgLoadAbort 句柄');
  });

  test.it('Cycle 3 回归：PointerEvent 多指触控忽略非主指 pointerId，防止图像瞬移', () => {
    const { ImageViewer, document } = createImageViewerHarness({ PointerEvent: function () {} });
    const container = document.getElementById('image-viewer-container');
    ImageViewer.init();
    ImageViewer.open('blob:multi-touch.png');

    container.dispatch('pointerdown', { button: 0, pointerId: 10, clientX: 50, clientY: 50 });
    document.dispatchEvent('pointermove', { pointerId: 10, clientX: 70, clientY: 70 });
    assert.equal(ImageViewer.translateX, 20);
    // 第二指 pointerId=99 触发 move/up 不得篡改位移或误结束拖拽
    document.dispatchEvent('pointermove', { pointerId: 99, clientX: 500, clientY: 500 });
    assert.equal(ImageViewer.translateX, 20);
    document.dispatchEvent('pointerup', { pointerId: 99 });
    assert.equal(ImageViewer.isDragging, true);
    document.dispatchEvent('pointerup', { pointerId: 10 });
    assert.equal(ImageViewer.isDragging, false);
  });

  test.it('T18: open() 校验 blob:/data:image/ 白名单与 baseURI 兜底，托管 _suppressClickTimer 且移除死类 body.image-viewer-open', async () => {
    const { ImageViewer, document } = createImageViewerHarness({
      PointerEvent: undefined,
      withDialogMethods: false
    });
    const overlay = document.getElementById('image-viewer');
    overlay.open = false;
    overlay.showModal = () => { overlay.open = true; };
    overlay.close = () => { overlay.open = false; };
    overlay.classList.add('is-hidden');

    ImageViewer.init();
    const container = document.getElementById('image-viewer-container');
    const img = document.getElementById('image-viewer-img');

    // 1. 协议白名单：拒绝 http/https/javascript/data:text/html/无合法协议相对路径
    for (const badSrc of ['https://evil.example/a.png', 'http://evil.example/a.png', 'javascript:alert(1)', 'data:text/html,<script>1</script>', 'relative.png']) {
      ImageViewer.open(badSrc, 'https://evil.example/book/ch1.xhtml');
      assert.equal(overlay.classList.contains('is-hidden'), true, `应拒绝非白名单 URL: ${badSrc}`);
      assert.equal(img.src || '', '', `被拒 URL 不得写入 img.src: ${badSrc}`);
    }

    // 2. 放行 data:image/ 与 blob:，且不再向 document.body 写入死类 image-viewer-open
    ImageViewer.open('data:image/png;base64,AA==');
    assert.equal(overlay.classList.contains('is-hidden'), false);
    assert.equal(img.src, 'data:image/png;base64,AA==');
    assert.equal(document.body.classList.contains('image-viewer-open'), false, '不应写入死类 body.image-viewer-open');

    // 3. 拖拽释放后 _suppressClickTimer 受托管，close()/unmount() 立即 clearTimeout 清理
    container.dispatch('mousedown', { button: 0, clientX: 10, clientY: 10 });
    document.dispatchEvent('mousemove', { clientX: 30, clientY: 30 });
    document.dispatchEvent('mouseup', {});
    assert.notEqual(ImageViewer._suppressClickTimer, null, '拖拽结束应调度受托管的 _suppressClickTimer');
    ImageViewer.close();
    assert.equal(ImageViewer._suppressClickTimer, null, 'close() 必须清理未触发的 _suppressClickTimer');

    // 4. unmount 同样清理 _suppressClickTimer
    ImageViewer.open('blob:https://ext.local/img-4');
    container.dispatch('mousedown', { button: 0, clientX: 10, clientY: 10 });
    document.dispatchEvent('mousemove', { clientX: 30, clientY: 30 });
    document.dispatchEvent('mouseup', {});
    assert.notEqual(ImageViewer._suppressClickTimer, null);
    ImageViewer.unmount();
    assert.equal(ImageViewer._suppressClickTimer, null, 'unmount() 必须清理未触发的 _suppressClickTimer');
  });
});
