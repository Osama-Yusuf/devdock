// Live lists keep their DOM nodes by key. A layout can update its controls without
// visiting the children of a list or an independently mounted panel.
const Live = (() => {
  // Bind only to hosts that last for this mount. Removed list rows never enter this scope.
  function listeners() {
    const bindings = [];
    return {
      on(target, type, handler) {
        target.addEventListener(type, handler);
        bindings.push([target, type, handler]);
      },
      clear() {
        for (const [target, type, handler] of bindings) target.removeEventListener(type, handler);
        bindings.length = 0;
      },
    };
  }

  // Finish transient UI cleanup immediately when its view leaves.
  function delayedCleanup() {
    const pending = new Map();
    return {
      after(fn, delay) {
        const timer = setTimeout(() => { pending.delete(timer); fn(); }, delay);
        pending.set(timer, fn);
      },
      flush() {
        for (const [timer, fn] of pending) { clearTimeout(timer); fn(); }
        pending.clear();
      },
    };
  }

  function stableOrder(items, previous, keyOf, compare) {
    const remaining = new Map(items.map(item => [keyOf(item), item]));
    const ordered = [];
    for (const key of previous) {
      if (!remaining.has(key)) continue;
      ordered.push(remaining.get(key));
      remaining.delete(key);
    }
    const arrivals = [...remaining.values()];
    return ordered.concat(compare ? arrivals.sort(compare) : arrivals);
  }

  function page(items, requested, size) {
    const index = Math.max(0, Math.min(requested, Math.ceil(items.length / size) - 1));
    const start = index * size;
    const rows = items.slice(start, start + size);
    return { index, rows, first: rows.length ? start + 1 : 0, last: start + rows.length };
  }

  function text(el, value) {
    value = String(value);
    if (el.textContent === value) return;
    if (el.firstChild?.nodeType === 3 && el.childNodes.length === 1) el.firstChild.data = value;
    else el.textContent = value;
  }

  function hidden(el, hide) {
    if (el.hidden !== hide) el.hidden = hide;
  }

  function attr(el, name, value) {
    if (name === 'title' && el.hasAttribute('data-tip')) name = 'data-tip';
    if (el.getAttribute(name) !== String(value)) el.setAttribute(name, value);
  }

  function reconcile(parent, entries, patch, holdOrder = false) {
    const wanted = new Set(entries.map(([key]) => key));
    const nodes = new Map();
    for (const node of [...parent.children]) {
      if (wanted.has(node._liveKey)) nodes.set(node._liveKey, node);
      else node.remove();
    }
    // An interaction can hold rows in place while their keys and groups stay the same.
    if (holdOrder && nodes.size === entries.length && entries.every(([key, , group]) => nodes.get(key)._orderGroup === group)) {
      entries = stableOrder(entries, nodes.keys(), entry => entry[0]);
    }
    let next = parent.firstElementChild;
    for (const [key, value, group] of entries) {
      const old = nodes.get(key);
      const node = patch(old, value, key);
      if (old && node !== old) {
        old.replaceWith(node);
        if (next === old) next = node;
      }
      node._liveKey = key;
      node._orderGroup = group;
      if (node !== next) parent.insertBefore(node, next);
      next = node.nextElementSibling;
    }
  }

  /**
   * Reconcile a host with trusted HTML, retaining matching DOM nodes and the
   * contents of live lists and slots. Identical markup skips parsing while the
   * cached first child is attached. Assigning el.html uses this same renderer.
   */
  function render(el, html) {
    if (el.firstChild?._parentHTML === html || (!el.firstChild && !html)) return;
    // SVG fragments need the namespace of the live parent.
    const fresh = el.namespaceURI === 'http://www.w3.org/2000/svg'
      ? el.cloneNode(false) : document.createElement('template');
    fresh.innerHTML = html;
    morph(el, fresh.content || fresh);
    if (el.firstChild) el.firstChild._parentHTML = html;
  }
  if (typeof Element !== 'undefined') {
    Object.defineProperty(Element.prototype, 'html', {
      configurable: true,
      set(html) { render(this, html); },
    });
  }

  function morph(live, next) {
    const now = live.childNodes, want = [...next.childNodes];
    want.forEach((n, i) => {
      const o = now[i];
      if (!o) return live.appendChild(n);
      if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) return live.replaceChild(n, o);
      if (n.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
      morphElement(o, n);
    });
    while (now.length > want.length) live.lastChild.remove();
  }
  function morphElement(o, n) {
    const slot = n.getAttribute('data-live-slot');
    const list = n.hasAttribute('data-live-list');
    if ((list && !o.hasAttribute('data-live-list')) ||
        (slot !== null && (o.getAttribute('data-live-slot') !== slot || o.id !== n.id))) o.replaceChildren();
    // tooltip.js moved this one's title to data-tip while it was hovered: keep it there
    if (o.hasAttribute('data-tip') && n.hasAttribute('title')) { n.dataset.tip = n.getAttribute('title'); n.removeAttribute('title'); }
    let changed = false;
    for (const { name } of [...o.attributes]) if (!n.hasAttribute(name)) { o.removeAttribute(name); changed = true; }
    for (const { name, value } of n.attributes) if (o.getAttribute(name) !== value) { o.setAttribute(name, value); changed = true; }
    // focus stays with the item, not the spot: a re-sort put another row's button here
    if (changed && o === document.activeElement) o.blur();
    // what the markup says once the user has clicked or typed: the attribute alone no longer
    // moves it. A field keeps what's being typed into it until focus leaves
    if (o.nodeName === 'INPUT' && (o.type === 'checkbox' || o.type === 'radio')) o.checked = n.hasAttribute('checked');
    else if (o.nodeName === 'INPUT' && o.type !== 'file' && o !== document.activeElement && o.value !== n.value) o.value = n.value;
    if (o.nodeName === 'OPTION') o.selected = n.hasAttribute('selected');
    if (slot === null && !list) morph(o, n);
  }

  function markup(node, html) {
    if (node && node._liveHTML === html) return node;
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    const fresh = template.content.firstElementChild;
    if (node && node.nodeName === fresh.nodeName) morphElement(node, fresh);
    else node = fresh;
    node._liveHTML = html;
    return node;
  }

  function regions() {
    const lists = [];
    return {
      list(entries) {
        lists.push(entries);
        return `data-live-list="${lists.length - 1}"`;
      },
      render(root, shell) {
        root.html = shell;
        for (const parent of root.querySelectorAll('[data-live-list]')) {
          if (root.contains(parent.closest('[data-live-slot]'))) continue;
          const entries = lists[parent.dataset.liveList];
          if (entries) reconcile(parent, entries, markup);
        }
      },
    };
  }
  return { listeners, delayedCleanup, stableOrder, page, text, attr, hidden, reconcile, markup, regions, render };
})();
if (typeof module !== 'undefined') module.exports = Live;
