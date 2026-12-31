/**
 * src/reader/image-viewer.js — 图片全屏预览器（<dialog> + pointer capture + 0.2x–8x）
 */
(function () {
  'use strict';

  const ZOOM_MIN_SCALE = 0.2;
  const ZOOM_MAX_SCALE = 8;
  const WHEEL_ZOOM_STEP = 0.15;
  const BUTTON_ZOOM_STEP = 0.3;
  const ALLOWED_IMAGE_SRC_RE = /^(?:blob:|data:image\/)/i;

  function _normalizeAllowedImageSrc(src, baseURI) {
    const raw = String(src || '').trim();
    if (!raw) return '';
    let resolved = raw;
    if (!ALLOWED_IMAGE_SRC_RE.test(raw)) {
      const effectiveBase = baseURI || (typeof document !== 'undefined' ? document.baseURI : '');
      if (effectiveBase) {
        try {
          resolved = new URL(raw, effectiveBase).href;
        } catch (err) {
          console.warn('[ImageViewer] invalid image src:', raw, err);
          return '';
        }
      }
    }
    return ALLOWED_IMAGE_SRC_RE.test(resolved) ? resolved : '';
  }

  const ImageViewer = {
    overlay: null,
    img: null,
    container: null,
    scale: 1,
    translateX: 0,
    translateY: 0,
    isDragging: false,
    startX: 0,
    startY: 0,
    _boundDocument: null,
    _keydownHandler: null,
    _isKeyDownBound: false,
    _onMouseMove: null,
    _onMouseUp: null,
    _suppressClickTimer: null,

    init() {
      this.overlay = document.getElementById('image-viewer');
      this.img = document.getElementById('image-viewer-img');
      this.container = document.getElementById('image-viewer-container');

      if (this._boundDocument === document) {
        this._bindGlobalEvents();
        return;
      }
      this._boundDocument = document;

      document.getElementById('image-viewer-close')?.addEventListener('click', () => this.close());
      this.overlay?.addEventListener('click', (e) => {
        if (this._suppressNextClick) {
          this._suppressNextClick = false;
          return;
        }
        if (e.target === this.overlay || e.target === this.container) this.close();
      });

      document.getElementById('img-zoom-in')?.addEventListener('click', () => this.zoom(BUTTON_ZOOM_STEP));
      document.getElementById('img-zoom-out')?.addEventListener('click', () => this.zoom(-BUTTON_ZOOM_STEP));
      document.getElementById('img-zoom-reset')?.addEventListener('click', () => this.resetTransform());

      this.container?.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.zoom(e.deltaY > 0 ? -WHEEL_ZOOM_STEP : WHEEL_ZOOM_STEP, e.clientX, e.clientY);
      }, { passive: false });

      let dragStartX = 0;
      let dragStartY = 0;
      this._pendingPointerId = null;
      this._activePointerId = null;

      this._onMouseMove = (e) => {
        if (!this.isDragging) return;
        if (e.pointerId !== undefined && this._pendingPointerId !== null && e.pointerId !== this._pendingPointerId) return;
        const moved = Math.hypot((e.clientX || 0) - dragStartX, (e.clientY || 0) - dragStartY);
        if (moved > 4) {
          this._suppressNextClick = true;
          // 延迟到真实拖动发生后才捕获指针，避免单击图片时 target 被重定向到 container 触发误关窗和阻断 dblclick
          if (this._activePointerId === null && this._pendingPointerId !== null && this.container?.setPointerCapture) {
            this._activePointerId = this._pendingPointerId;
            try { this.container.setPointerCapture(this._activePointerId); } catch (err) {
              console.warn('[ImageViewer] setPointerCapture failed:', err);
            }
          }
        }
        if (moved <= 4 && !this._suppressNextClick) return;
        this.translateX = e.clientX - this.startX;
        this.translateY = e.clientY - this.startY;
        this.applyTransform();
      };

      this._onMouseUp = (e) => {
        if (e && e.pointerId !== undefined && this._pendingPointerId !== null && e.pointerId !== this._pendingPointerId) return;
        this._stopDragging();
      };

      const usePointer = typeof PointerEvent !== 'undefined';

      const startDrag = (e) => {
        if (e.button !== 0) return;
        if (this.isDragging && this._pendingPointerId !== null && e.pointerId !== undefined && e.pointerId !== this._pendingPointerId) return;
        this._clearSuppressClickTimer();
        this.isDragging = true;
        dragStartX = e.clientX || 0;
        dragStartY = e.clientY || 0;
        this._pendingPointerId = (usePointer && e.pointerId !== undefined) ? e.pointerId : null;
        if (this.img) this.img.style.transition = 'none';
        this.startX = e.clientX - this.translateX;
        this.startY = e.clientY - this.translateY;
        e.preventDefault();
        if (usePointer) {
          document.addEventListener('pointermove', this._onMouseMove);
          document.addEventListener('pointerup', this._onMouseUp);
          document.addEventListener('pointercancel', this._onMouseUp);
        } else {
          document.addEventListener('mousemove', this._onMouseMove);
          document.addEventListener('mouseup', this._onMouseUp);
        }
      };

      this.container?.addEventListener(usePointer ? 'pointerdown' : 'mousedown', startDrag);
      this.container?.addEventListener('dblclick', (e) => {
        if (this.scale > 1.01) {
          this.resetTransform();
        } else {
          this.scale = 2;
          this.translateX = 0;
          this.translateY = 0;
          this.applyTransform();
        }
        e.preventDefault();
      });
      this.overlay?.addEventListener('cancel', (e) => {
        e.preventDefault();
        this.close();
      });

      this._keydownHandler = (e) => {
        if (!this.overlay || this.overlay.classList.contains('is-hidden')) return;
        if (e.key === '+' || e.key === '=') { e.preventDefault(); this.zoom(BUTTON_ZOOM_STEP); }
        else if (e.key === '-') { e.preventDefault(); this.zoom(-BUTTON_ZOOM_STEP); }
        else if (e.key === '0') { e.preventDefault(); this.resetTransform(); }
      };
      this._bindGlobalEvents();
    },

    _bindGlobalEvents() {
      if (!this._keydownHandler || this._isKeyDownBound) return;
      document.addEventListener('keydown', this._keydownHandler);
      this._isKeyDownBound = true;
    },

    _clearSuppressClickTimer() {
      if (this._suppressClickTimer !== null) {
        clearTimeout(this._suppressClickTimer);
        this._suppressClickTimer = null;
      }
    },

    _stopDragging() {
      if (this._activePointerId !== null && this.container?.releasePointerCapture) {
        try { this.container.releasePointerCapture(this._activePointerId); } catch (err) {
          console.warn('[ImageViewer] releasePointerCapture failed:', err);
        }
      }
      this._activePointerId = null;
      this._pendingPointerId = null;
      if (this.isDragging) {
        this.isDragging = false;
        if (this.img) this.img.style.transition = 'transform 0.2s ease';
      }
      if (this._suppressNextClick) {
        this._clearSuppressClickTimer();
        this._suppressClickTimer = setTimeout(() => {
          this._suppressClickTimer = null;
          this._suppressNextClick = false;
        }, 0);
      }
      if (this._onMouseMove) {
        document.removeEventListener('pointermove', this._onMouseMove);
        document.removeEventListener('mousemove', this._onMouseMove);
      }
      if (this._onMouseUp) {
        document.removeEventListener('pointerup', this._onMouseUp);
        document.removeEventListener('pointercancel', this._onMouseUp);
        document.removeEventListener('mouseup', this._onMouseUp);
      }
    },

    _abortImgLoad() {
      if (this._imgLoadAbort) {
        this._imgLoadAbort.abort();
        this._imgLoadAbort = null;
      }
    },

    open(src, baseURI) {
      if (!this.img || !this.overlay || !src) return;
      const safeSrc = _normalizeAllowedImageSrc(src, baseURI);
      if (!safeSrc) return;
      this._abortImgLoad();
      this.resetTransform();
      if (this.img.style) {
        this.img.style.width = '';
        this.img.style.height = '';
      }
      if (typeof this.img.addEventListener === 'function') {
        const imgEl = this.img;
        const loadCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        this._imgLoadAbort = loadCtrl;
        const opt = loadCtrl ? { once: true, signal: loadCtrl.signal } : { once: true };
        imgEl.addEventListener('load', () => {
          if (this._imgLoadAbort === loadCtrl) this._imgLoadAbort = null;
          const rect = typeof imgEl.getBoundingClientRect === 'function' ? imgEl.getBoundingClientRect() : null;
          if ((imgEl.naturalWidth === 0 || (rect && rect.width === 0)) && imgEl.style) {
            imgEl.style.width = 'min(80vw, 80vh)';
            imgEl.style.height = 'auto';
          }
        }, opt);
        imgEl.addEventListener('error', () => {
          if (this._imgLoadAbort === loadCtrl) this._abortImgLoad();
        }, opt);
      }
      this.img.src = safeSrc;
      this.overlay.classList.remove('is-hidden');
      if (typeof this.overlay.showModal === 'function' && !this.overlay.open) {
        try { this.overlay.showModal(); } catch (err) {
          console.warn('[ImageViewer] dialog.showModal fallback:', err);
        }
      }
    },

    close() {
      this._abortImgLoad();
      this._stopDragging();
      this._clearSuppressClickTimer();
      this._suppressNextClick = false;
      if (this.overlay) {
        if (typeof this.overlay.close === 'function' && this.overlay.open) {
          try { this.overlay.close(); } catch (err) {
            console.warn('[ImageViewer] dialog.close fallback:', err);
          }
        }
        this.overlay.classList.add('is-hidden');
      }
      if (this.img) {
        if (typeof this.img.removeAttribute === 'function') this.img.removeAttribute('src');
        else this.img.src = '';
      }
    },

    zoom(delta, clientX, clientY) {
      const oldScale = this.scale;
      let nextScale;
      if (Math.abs(delta) > 5) {
        nextScale = delta > 0 ? ZOOM_MAX_SCALE : ZOOM_MIN_SCALE;
      } else {
        const factor = delta >= 0 ? (1 + delta) : (1 / (1 + Math.abs(delta)));
        nextScale = oldScale * factor;
      }
      const newScale = Math.round(Math.max(ZOOM_MIN_SCALE, Math.min(ZOOM_MAX_SCALE, nextScale)) * 1000) / 1000;
      if (newScale === oldScale) return;
      if (
        Number.isFinite(clientX) && Number.isFinite(clientY) &&
        (clientX !== 0 || clientY !== 0) &&
        this.container && typeof this.container.getBoundingClientRect === 'function'
      ) {
        const rect = this.container.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          const cx = clientX - (rect.left + rect.width / 2);
          const cy = clientY - (rect.top + rect.height / 2);
          const ratio = newScale / oldScale;
          this.translateX = cx - (cx - this.translateX) * ratio;
          this.translateY = cy - (cy - this.translateY) * ratio;
        }
      }
      this.scale = newScale;
      this.applyTransform();
    },

    resetTransform() {
      this._stopDragging();
      this._clearSuppressClickTimer();
      this._suppressNextClick = false;
      this.scale = 1;
      this.translateX = 0;
      this.translateY = 0;
      this.applyTransform();
    },

    applyTransform() {
      if (!this.img) return;
      this.img.style.transform = `translate(${this.translateX}px, ${this.translateY}px) scale(${this.scale})`;
    },

    mount(context) {
      this.init();
      if (this._mountAbort) { this._mountAbort.abort(); this._mountAbort = null; }
      if (context?.renderer && typeof context.renderer.on === 'function') {
        const activeSignal = context.signal || (typeof AbortController === 'function' ? (this._mountAbort = new AbortController()).signal : null);
        context.renderer.on('image-click', (payload) => {
          if (payload?.src) this.open(payload.src, payload.baseURI);
        }, activeSignal ? { signal: activeSignal } : undefined);
      }
    },

    unmount() {
      if (this._mountAbort) { this._mountAbort.abort(); this._mountAbort = null; }
      if (this._keydownHandler && this._isKeyDownBound) {
        document.removeEventListener('keydown', this._keydownHandler);
        this._isKeyDownBound = false;
      }
      this._stopDragging();
      this.close();
    }
  };

  window.ImageViewer = ImageViewer;
})();
