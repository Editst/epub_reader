/**
 * src/popup/popup.js
 * Popup 快速入口 — 1 事务最近书籍列表 + 按需前 6 张封面 + 事件委托
 */
Utils.applyCachedUiTheme();

document.addEventListener('DOMContentLoaded', () => {
  const MAX_POPUP_COVERS = 6;
  const openBtn    = document.getElementById('open-btn');
  const homeBtn    = document.getElementById('home-btn');
  const recentList = document.getElementById('recent-list');
  const emptyState = document.getElementById('empty-state');
  let recentBooksRenderSeq = 0;
  let _coverObserver = null;
  const removingBookIds = new Set();

  function mkEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  // Chrome 扩展 popup 在系统文件选择框弹出时失焦被自动销毁（close-on-deactivate），
  // 故在独立标签页（reader 欢迎页）中由用户发起文件选择。
  openBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('reader/reader.html') });
    window.close();
  });

  homeBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('home/home.html') });
    window.close();
  });

  function clearRenderedRecentItems() {
    if (_coverObserver) {
      _coverObserver.disconnect();
      _coverObserver = null;
    }
    recentList.querySelectorAll('[data-cover-url]').forEach((item) => {
      Utils.releaseElementCoverUrl(item);
    });
    recentList.innerHTML = '';
  }
  window.addEventListener('pagehide', clearRenderedRecentItems);

  function showEmptyState() {
    clearRenderedRecentItems();
    recentList.appendChild(emptyState);
    emptyState.classList.remove('is-hidden');
  }

  function loadRecentBooksSafely() {
    const renderSeq = ++recentBooksRenderSeq;
    return loadRecentBooks(renderSeq).catch((e) => {
      if (renderSeq !== recentBooksRenderSeq) return;
      console.warn('[Popup] loadRecentBooks failed:', e);
      showEmptyState();
    });
  }

  function openRecentItem(item) {
    if (!item?.dataset?.bookId || removingBookIds.has(item.dataset.bookId)) return;
    if (item.dataset.evicted === 'true') {
      const evictedTitle = item.dataset.bookTitle || '';
      const q = evictedTitle ? `?evictedBook=${encodeURIComponent(evictedTitle)}` : '';
      chrome.tabs.create({ url: chrome.runtime.getURL('home/home.html') + q });
      window.close();
      return;
    }
    chrome.tabs.create({
      url: chrome.runtime.getURL('reader/reader.html') + '?bookId=' + encodeURIComponent(item.dataset.bookId)
    });
    window.close();
  }

  Utils.delegate(recentList, 'click', '.recent-item-remove', (e, removeBtn) => {
    e.stopPropagation();
    const item = removeBtn.closest('.recent-item');
    const bookId = item?.dataset?.bookId;
    const bookTitle = item?.dataset?.bookTitle || '该书籍';
    if (!bookId || removingBookIds.has(bookId) || removeBtn.disabled) return;
    if (typeof confirm === 'function' && !confirm(Utils.formatRemoveBookConfirm(bookTitle))) {
      return;
    }
    removingBookIds.add(bookId);
    removeBtn.disabled = true;
    Promise.resolve(EpubStorage.removeBook(bookId))
      .then(() => {
        Utils.releaseElementCoverUrl(item);
      })
      .catch((err) => {
        console.warn('[Popup] remove recent book failed:', err);
        Utils.showToast('删除失败，请重试', 'error');
      })
      .finally(() => {
        removingBookIds.delete(bookId);
        removeBtn.disabled = false;
        loadRecentBooksSafely();
      });
  });
  Utils.delegateActivate(recentList, '.recent-item', (_e, item) => openRecentItem(item), {
    ignoreSelector: '.recent-item-remove'
  });

  Promise.resolve(EpubStorage.getPreferences())
    .then((prefs) => {
      if (prefs && typeof prefs === 'object') Utils.syncUiThemeCache(Utils.resolveHomeTheme(prefs));
    })
    .catch((err) => {
      console.warn('[Popup] get preferences failed:', err);
    });

  async function loadRecentBooks(renderSeq) {
    const books = (await EpubStorage.getShelfSnapshot()).slice(0, 20);
    if (renderSeq !== recentBooksRenderSeq) return;
    if (books.length === 0) {
      showEmptyState();
      return;
    }

    emptyState.classList.add('is-hidden');
    clearRenderedRecentItems();

    const fragment = typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : null;
    const itemEls = [];

    for (const book of books) {
      const isEvicted = book.hasFile === false;
      const item = mkEl('div', isEvicted ? 'recent-item is-evicted' : 'recent-item');
      item.setAttribute('tabindex', '0');
      item.setAttribute('role', 'button');
      item.dataset.bookId = book.id;
      if (isEvicted) item.dataset.evicted = 'true';
      const label = book.title || book.filename || '未知书名';
      item.dataset.bookTitle = label;

      const iconEl = mkEl('div', 'recent-item-icon', '📖');
      const infoEl = mkEl('div', 'recent-item-info');
      const titleEl = mkEl('div', 'recent-item-title', label);
      titleEl.title = book.title || book.filename || '';
      infoEl.append(
        titleEl,
        mkEl('div', 'recent-item-date', book.author || '未知作者'),
        mkEl('div', 'recent-item-date recent-item-opened-at', Utils.formatDate(book.lastOpened, ''))
      );

      item.append(iconEl, infoEl);

      if (book.pos && book.pos.percentage != null) {
        item.appendChild(mkEl('div', 'recent-item-progress', Utils.normalizePercent(book.pos.percentage).toFixed(1) + '%'));
      }
      if (isEvicted) item.appendChild(mkEl('span', 'recent-item-evicted', '需重导'));

      const removeBtn = mkEl('button', 'recent-item-remove', '✕');
      removeBtn.title = '移除';
      item.appendChild(removeBtn);

      itemEls.push({ book, item, iconEl });
      (fragment || recentList).appendChild(item);
    }

    if (fragment) recentList.appendChild(fragment);

    const renderSingleCover = async ({ book, item, iconEl }) => {
      if (!book || item.dataset.coverLoaded === '1') return;
      item.dataset.coverLoaded = '1';
      const coverBlob = await EpubStorage.getCover(book.id).catch(() => null);
      if (!coverBlob || renderSeq !== recentBooksRenderSeq) return;
      try {
        const img = Utils.createCoverImg(item, coverBlob);
        iconEl.textContent = '';
        iconEl.appendChild(img);
      } catch (coverErr) {
        Utils.releaseElementCoverUrl(item);
        console.warn('[Popup] render cover failed:', coverErr);
      }
    };

    // 首屏立即可见前 6 张并行加载，其余通过 IntersectionObserver 懒加载全部 20 项封面
    const visibleSlice = itemEls.slice(0, MAX_POPUP_COVERS);
    await Promise.all(visibleSlice.map(renderSingleCover));
    if (renderSeq !== recentBooksRenderSeq) return;

    const restSlice = itemEls.slice(MAX_POPUP_COVERS);
    if (restSlice.length > 0) {
      const entryMap = new WeakMap();
      const observer = Utils.createLazyCoverObserver((target, obs) => {
        if (renderSeq !== recentBooksRenderSeq) {
          obs.disconnect();
          return;
        }
        const meta = entryMap.get(target);
        if (meta) renderSingleCover(meta);
      }, { root: recentList, rootMargin: '80px 0px' });
      if (observer) {
        _coverObserver = observer;
        for (const entry of restSlice) {
          entryMap.set(entry.item, entry);
          observer.observe(entry.item);
        }
      } else {
        restSlice.forEach((entry) => {
          renderSingleCover(entry);
        });
      }
    }
  }

  loadRecentBooksSafely();
});
