/**
 * Image Viewer Module
 * Click-to-enlarge with zoom/pan support
 */
(function () {
  'use strict';

  const ZOOM_MIN_SCALE  = 0.2;
  const ZOOM_MAX_SCALE  = 8;
  const WHEEL_ZOOM_STEP = 0.15;
  const BUTTON_ZOOM_STEP = 0.3;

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
  hookedRenditions: new WeakSet(),
  hookedDocuments: new WeakSet(),
  _boundDocument: null,
  _contextSeq: 0,
  _rendition: null,
  _keydownHandler: null,
  _isKeyDownBound: false,
  _onMouseMove: null,
  _onMouseUp: null,

  init() {
    this.overlay = document.getElementById('image-viewer');
    this.img = document.getElementById('image-viewer-img');
    this.container = document.getElementById('image-viewer-container');

    if (this._boundDocument === document) {
      this._bindGlobalEvents();
      return;
    }
    this._boundDocument = document;

    // Close handlers
    document.getElementById('image-viewer-close')?.addEventListener('click', () => this.close());
    this.overlay?.addEventListener('click', (e) => {
      if (this._suppressNextClick) {
        this._suppressNextClick = false;
        return;
      }
      if (e.target === this.overlay || e.target === this.container) this.close();
    });

    // Zoom controls
    document.getElementById('img-zoom-in')?.addEventListener('click', () => this.zoom(BUTTON_ZOOM_STEP));
    document.getElementById('img-zoom-out')?.addEventListener('click', () => this.zoom(-BUTTON_ZOOM_STEP));
    document.getElementById('img-zoom-reset')?.addEventListener('click', () => this.resetTransform());

    // Mouse wheel zoom
    this.container?.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -WHEEL_ZOOM_STEP : WHEEL_ZOOM_STEP;
      this.zoom(delta);
    }, { passive: false });

    // Drag to pan (pointer capture + mouse fallback for mock DOM)
    let dragStartX = 0;
    let dragStartY = 0;
    let activePointerId = null;

    this._onMouseMove = (e) => {
      if (!this.isDragging) return;
      if (Math.hypot((e.clientX || 0) - dragStartX, (e.clientY || 0) - dragStartY) > 4) {
        this._suppressNextClick = true;
      }
      this.translateX = e.clientX - this.startX;
      this.translateY = e.clientY - this.startY;
      this.applyTransform();
    };

    this._onMouseUp = (e) => {
      if (activePointerId !== null && this.container?.releasePointerCapture) {
        try { this.container.releasePointerCapture(activePointerId); } catch (err) {
          console.warn('[ImageViewer] releasePointerCapture failed:', err);
        }
      }
      activePointerId = null;
      this._stopDragging();
    };

    const startDrag = (e) => {
      if (e.button !== 0) return;
      this.isDragging = true;
      dragStartX = e.clientX || 0;
      dragStartY = e.clientY || 0;
      if (this.img) this.img.style.transition = 'none';
      this.startX = e.clientX - this.translateX;
      this.startY = e.clientY - this.translateY;
      e.preventDefault();
      if (e.pointerId !== undefined && this.container?.setPointerCapture) {
        activePointerId = e.pointerId;
        try { this.container.setPointerCapture(e.pointerId); } catch (err) {
          console.warn('[ImageViewer] setPointerCapture failed:', err);
        }
      }
      document.addEventListener('pointermove', this._onMouseMove);
      document.addEventListener('pointerup', this._onMouseUp);
      document.addEventListener('mousemove', this._onMouseMove);
      document.addEventListener('mouseup', this._onMouseUp);
    };

    this.container?.addEventListener('pointerdown', startDrag);
    this.container?.addEventListener('mousedown', (e) => {
      if (!this.isDragging) startDrag(e);
    });
    this.overlay?.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });

    // Keyboard
    this._keydownHandler = (e) => {
      if (!this.overlay || this.overlay.classList.contains('is-hidden')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        this.zoom(BUTTON_ZOOM_STEP);
      } else if (e.key === '-') {
        e.preventDefault();
        this.zoom(-BUTTON_ZOOM_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        this.resetTransform();
      }
    };
    this._isKeyDownBound = false;
    this._bindGlobalEvents();
  },

  _bindGlobalEvents() {
    if (!this._keydownHandler || this._isKeyDownBound) return;
    document.addEventListener('keydown', this._keydownHandler);
    this._isKeyDownBound = true;
  },

  _stopDragging() {
    if (this.isDragging) {
      this.isDragging = false;
      if (this.img) this.img.style.transition = 'transform 0.2s ease';
    }
    if (this._onMouseMove) {
      document.removeEventListener('pointermove', this._onMouseMove);
      document.removeEventListener('mousemove', this._onMouseMove);
    }
    if (this._onMouseUp) {
      document.removeEventListener('pointerup', this._onMouseUp);
      document.removeEventListener('mouseup', this._onMouseUp);
    }
  },

  /**
   * Open the image viewer with a given src URL
   * @param {string} src - Image source URL (blob or data URL)
   */
  open(src) {
    if (!this.img || !this.overlay) return;
    this.resetTransform();
    this.img.src = src;
    this.overlay.classList.remove('is-hidden');
    if (typeof this.overlay.showModal === 'function' && !this.overlay.open) {
      try {
        this.overlay.showModal();
      } catch (err) {
        console.warn('[ImageViewer] dialog.showModal fallback:', err);
      }
    }
    document.body?.classList.add('image-viewer-open');
  },

  close() {
    this._stopDragging();
    this._suppressNextClick = false;
    if (this.overlay) {
      if (typeof this.overlay.close === 'function' && this.overlay.open) {
        try {
          this.overlay.close();
        } catch (err) {
          console.warn('[ImageViewer] dialog.close fallback:', err);
        }
      }
      this.overlay.classList.add('is-hidden');
    }
    if (this.img) this.img.src = '';
    document.body?.classList.remove('image-viewer-open');
  },

  zoom(delta) {
    this.scale = Math.max(ZOOM_MIN_SCALE, Math.min(ZOOM_MAX_SCALE, this.scale + delta));
    this.applyTransform();
  },

  resetTransform() {
    this._stopDragging();
    this._suppressNextClick = false;
    this.scale = 1;
    this.translateX = 0;
    this.translateY = 0;
    this.applyTransform();
  },

  applyTransform() {
    if (!this.img) return;
    this.img.style.transform =
      `translate(${this.translateX}px, ${this.translateY}px) scale(${this.scale})`;
  },


  mount(context) {
    this.init();
    if (!context?.rendition) return;
    this.hookRendition(context.rendition);
  },

  unmount() {
    this._contextSeq++;
    this._rendition = null;
    if (this._keydownHandler && this._isKeyDownBound) {
      document.removeEventListener('keydown', this._keydownHandler);
      this._isKeyDownBound = false;
    }
    this._stopDragging();
    this.close();
  },

  _currentContext() {
    return {
      seq: this._contextSeq,
      rendition: this._rendition
    };
  },

  _isCurrentContext(context) {
    return !!context &&
      context.seq === this._contextSeq &&
      context.rendition === this._rendition;
  },

  /**
   * Hook into epub.js rendition to intercept image clicks inside EPUB iframes
   * @param {object} rendition - epub.js rendition object
   */
  hookRendition(rendition) {
    if (!rendition) return;
    if (this._rendition !== rendition) {
      this._contextSeq++;
      this._rendition = rendition;
    }
    const context = this._currentContext();
    if (!this.hookedRenditions.has(rendition)) {
      this.hookedRenditions.add(rendition);
      rendition.hooks.content.register((contents) => this.bindContentImages(contents, context));
    }

    if (typeof rendition.getContents === 'function') {
      rendition.getContents().forEach((contents) => this.bindContentImages(contents, context));
    }
  },

  bindContentImages(contents, context = this._currentContext()) {
    if (!this._isCurrentContext(context)) return;
    const doc = contents && contents.document;
    if (!doc || this.hookedDocuments.has(doc)) return;
    this.hookedDocuments.add(doc);
    if (typeof doc.querySelectorAll !== 'function') return;

    const images = doc.querySelectorAll('img, image, svg image');
    images.forEach((img) => {
      img.classList.add('image-viewer-zoomable');
      img.addEventListener('click', (e) => {
        if (!this._isCurrentContext(context)) return;
        e.preventDefault();
        e.stopPropagation();

        let src = '';
        if (img.tagName.toLowerCase() === 'img') {
          src = img.src;
        } else {
          // SVG image element：href 可能是相对路径，先按文档 baseURI 归一化。
          const rawSrc = img.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || img.getAttribute('href') || '';
          if (rawSrc) {
            try {
              src = new URL(rawSrc, doc.baseURI || contents.document.baseURI).href;
            } catch (err) {
              console.warn('[ImageViewer] failed to resolve svg image href:', rawSrc, err);
              src = '';
            }
          }
        }

        if (src) {
          this.open(src);
        }
      });
    });
  }
  };

  window.ImageViewer = ImageViewer;
})();
