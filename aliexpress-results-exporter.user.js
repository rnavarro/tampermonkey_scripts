// ==UserScript==
// @name         AliExpress Results Exporter
// @namespace    rnavarro.aliexpress.results
// @version      1.3
// @description  Copy the visible AliExpress product results (store all-items / search grid) as TSV or JSON, with a debug dump for cards the parser can't classify
// @author       rnavarro
// @match        https://www.aliexpress.com/store/*
// @match        https://www.aliexpress.us/store/*
// @match        https://www.aliexpress.com/w/*
// @match        https://www.aliexpress.us/w/*
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/rnavarro/tampermonkey_scripts/main/aliexpress-results-exporter.user.js
// @updateURL    https://raw.githubusercontent.com/rnavarro/tampermonkey_scripts/main/aliexpress-results-exporter.user.js
// @supportURL   https://github.com/rnavarro/tampermonkey_scripts/issues
// ==/UserScript==
(function () {
  'use strict';

  // These cards carry no stable class (the wrappers are class-less <div>s with everything in
  // inline styles), so every selector below anchors on structural / attribute signals:
  //   card      → a[href*="/item/"]        (one anchor per product)
  //   itemId    → /item/(\d+).html         (from the href path)
  //   productId → utlogmap/logmap/data-* JSON or direct data-* id attribute on the anchor /
  //               ancestor card; falls back to the URL itemId (AliExpress productId == itemId)
  //   title     → img[alt] → img[title] → a[title] → card text (price/"sold" stripped)
  //   image     → img.currentSrc → img[src] → img[data-src] → first srcset URL
  //   sold      → "N sold" text
  //   price     → decoded from the pdp_npi href param (gives both list + sale price)
  //   badges    → experimental DOM text match on the card anchor (Free shipping, US stock,
  //               Choice, Top Brand, …); AliExpress has no stable badge classes

  const ITEM_HREF = /\/item\/(\d+)\.html/;

  // pdp_npi looks like: 4@dis!USD!US $56.96!US $56.39!!!56.96!56.39!@2103...!12000...!sh!US!...
  // The bare numeric fields (no "US $" prefix) are [listPrice, salePrice]; currency is field 1.
  function priceFromNpi(href) {
    const raw = href.match(/[?&]pdp_npi=([^&]+)/)?.[1];
    if (!raw) return null;
    let s; try { s = decodeURIComponent(raw); } catch (e) { s = raw; }
    const parts = s.split('!');
    const currency = /^[A-Z]{3}$/.test(parts[1] || '') ? parts[1] : 'USD';
    const nums = parts.filter(p => /^\d+(\.\d+)?$/.test(p)).map(Number);
    if (!nums.length) return { currency };
    const list = nums[0], sale = nums.length > 1 ? nums[1] : nums[0];
    return { currency, price: Math.min(list, sale), priceList: Math.max(list, sale) };
  }

  // Fallback when there's no pdp_npi: first "$NN.NN" in the card text.
  function priceFromText(a) {
    const m = a.textContent.match(/\$\s?([\d,]+(?:\.\d+)?)/);
    return m ? { currency: 'USD', price: Number(m[1].replace(/,/g, '')), priceList: null } : {};
  }

  // Parse a possibly URL-encoded (or double-encoded) JSON attribute value.
  function parseJsonish(raw) {
    if (!raw) return null;
    const tries = [raw];
    try { tries.push(decodeURIComponent(raw)); } catch (e) {}
    try { tries.push(decodeURIComponent(decodeURIComponent(raw))); } catch (e) {}
    for (const s of tries) {
      const t = s.trim();
      if (!t) continue;
      try {
        let v = JSON.parse(t);
        if (typeof v === 'string' && v.trim().startsWith('{')) {
          try { v = JSON.parse(v); } catch (e) {}
        }
        if (v && typeof v === 'object') return v;
      } catch (e) {}
    }
    return null;
  }

  const LOGMAP_KEYS = ['x_object_id', 'productId', 'product_id', 'productid', 'itemId', 'item_id', 'itemid', 'prod'];
  const ID_RE = /^\d{6,}$/;
  const DIRECT_ID_ATTR = /^(?:data-)?(?:product|item|prod)[-_]?id$/i;

  function idFromLogmapObject(obj, depth) {
    if (!obj || typeof obj !== 'object' || depth > 3) return null;
    for (const k of LOGMAP_KEYS) {
      const v = obj[k];
      if (v != null && ID_RE.test(String(v).trim())) return String(v).trim();
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        const nested = idFromLogmapObject(v, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }

  function idFromLogmapString(raw) {
    if (!raw) return null;
    const obj = parseJsonish(raw);
    if (obj) {
      const id = idFromLogmapObject(obj, 0);
      if (id) return id;
    }
    // Encoded / malformed JSON still often contains the key in plain text.
    let s = raw; try { s = decodeURIComponent(raw); } catch (e) {}
    const m = s.match(/["']?(?:x_object_id|product_?id|item_?id|prod)["']?\s*[:=]\s*["']?(\d{6,})/i);
    return m ? m[1] : null;
  }

  function productIdFromAttrs(el) {
    if (!el || !el.attributes) return null;
    for (const attr of el.attributes) {
      const name = attr.name;
      const val = (attr.value || '').trim();
      if (!val) continue;
      if (/logmap/i.test(name)) {
        const id = idFromLogmapString(val);
        if (id) return id;
        continue;
      }
      if (DIRECT_ID_ATTR.test(name) && ID_RE.test(val)) return val;
      if (name.startsWith('data-') && (val.startsWith('{') || /%7B/i.test(val) || /logmap/i.test(val))) {
        const id = idFromLogmapString(val);
        if (id) return id;
      }
    }
    return null;
  }

  function productIdFromText(el) {
    if (!el) return null;
    const text = el.textContent || '';
    const m = text.match(/["']?(?:x_object_id|product_?id|item_?id)["']?\s*[:=]\s*["']?(\d{6,})/i);
    return m ? m[1] : null;
  }

  function firstSrcsetUrl(s) {
    if (!s) return '';
    const first = s.split(',')[0].trim().split(/\s+/)[0];
    return first || '';
  }

  function imageOf(img) {
    return img.currentSrc ||
      img.getAttribute('src') ||
      img.getAttribute('data-src') ||
      firstSrcsetUrl(img.getAttribute('srcset')) ||
      '';
  }

  // Card text includes trailing UI chrome (promo, shipping, rating and spec chips)
  // after the real product title. Strip that tail without touching the title itself.
  function cleanCardTitle(raw) {
    // A "Save …" promo chip marks the start of the UI tail; drop everything after it.
    let s = String(raw || '')
      .replace(/\s*Save\s+(?:×|x\b|Lowest\s+price\s+in\s+90\s+days|with\s+no\s+interest|Extra\s+off\s+with\s+coins|(?:US\s*)?\$\s?[\d,.]+|\d+(?:\.\d+)?\s*%)[\s\S]*$/i, ' ')
      .replace(/(?:US\s*)?\$\s?[\d,]+(?:\.\d+)?/gi, ' ')
      .replace(/\d+(?:\.\d+)?\s*%(?:\s*off)?/gi, ' ')
      .replace(/[\d.,]+\s*[KkMm]?\+?\s*sold/gi, ' ');
    s = s
      .replace(/Extra\s+off\s+with\s+coins/gi, ' ')
      .replace(/See\s+preview/gi, ' ')
      .replace(/Similar\s+items/gi, ' ')
      .replace(/with\s+no\s+interest/gi, ' ');
    // Rating chips such as 4.9(73) or 5(1.2K). Spec fragments (· Portable · Metal)
    // sit beside the rating; only strip those when a rating was present.
    const ratingRe = /\b\d(?:\.\d)?\s*\(\d[\d.,]*\s*[KkMm]?\)/g;
    const hadRating = ratingRe.test(s);
    ratingRe.lastIndex = 0;
    s = s.replace(ratingRe, ' ');
    if (hadRating) s = s.replace(/(?:\s*·\s*[^·]+)+\s*$/g, ' ');
    s = s.replace(/(?:\s*Free\s+shipping)+\s*$/gi, ' ');
    return s
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-–—·|]+|[\s\-–—·|]+$/g, '')
      .trim();
  }

  function titleOf(c) {
    const imgAlt = (c.img.getAttribute('alt') || '').trim();
    if (imgAlt) return imgAlt;
    const imgTitle = (c.img.getAttribute('title') || '').trim();
    if (imgTitle) return imgTitle;
    const aTitle = (c.a.getAttribute('title') || '').trim();
    if (aTitle) return aTitle;
    // Last resort: card text with price, "N sold" and trailing UI fragments removed.
    return cleanCardTitle(c.a.textContent || '');
  }

  function productIdOf(c) {
    // 1. Anchor attributes: utlogmap / logmap / data-* JSON or direct data-product-id etc.
    const own = productIdFromAttrs(c.a);
    if (own) return own;
    // 2. Same signals on the closest ancestor / parent card element (up to 4 levels).
    let p = c.a.parentElement;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
      const fromParent = productIdFromAttrs(p);
      if (fromParent) return fromParent;
      // A single logmap/id attribute inside the parent card element; skip grid ancestors
      // that hold many products' maps.
      const hits = p.querySelectorAll
        ? p.querySelectorAll('[utlogmap],[logmap],[data-utlogmap],[data-logmap],[data-product-id],[data-productid],[data-item-id],[data-itemid]')
        : [];
      if (hits.length === 1) {
        const id = productIdFromAttrs(hits[0]);
        if (id) return id;
      }
    }
    // 3. Product id embedded in the link URL query or card text.
    const fromHref = (c.href || '').match(/[?&](?:product_?id|item_?id)=(\d{6,})/i);
    if (fromHref) return fromHref[1];
    const fromText = productIdFromText(c.a);
    if (fromText) return fromText;
    // 4. Fallback: AliExpress productId equals the numeric itemId in the /item/<id>.html URL,
    //    so the productId column is never blank even when the page drops utlogmap entirely.
    return c.itemId || null;
  }

  // Experimental: best-effort badge extraction by matching short leaf text inside the card.
  // AliExpress exposes no stable class/attribute for these chips.
  const BADGE_PATTERNS = [
    [/^free\s+shipping$/i, 'Free shipping'],
    [/^(?:ships?\s+from\s+us|us\s+stock)$/i, 'US stock'],
    [/^(?:aliexpress\s+)?choice$/i, 'Choice'],
    [/^top\s+brand$/i, 'Top Brand'],
    [/^best\s*seller$/i, 'Best seller'],
    [/^local\s+return$/i, 'Local return'],
    [/^fast\s+delivery$/i, 'Fast delivery'],
    [/^new\s+arrival$/i, 'New arrival']
  ];

  function badgesOf(c) {
    const out = [], seen = new Set();
    const title = titleOf(c);
    const els = c.a.querySelectorAll('span, div, i, b, em, strong, p, li, s');
    for (const el of els) {
      if (el.children.length) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 40 || txt === title) continue;
      for (const [re, label] of BADGE_PATTERNS) {
        if (!seen.has(label) && re.test(txt)) { seen.add(label); out.push(label); }
      }
    }
    return out.join(', ');
  }

  // A product card = an item link that actually holds a product image. Filters out stray
  // /item/ links (breadcrumbs, "recently viewed" text links, etc.).
  function cards() {
    const seen = new Set(), out = [];
    document.querySelectorAll('a[href*="/item/"]').forEach(a => {
      const href = a.getAttribute('href') || '';
      const itemId = href.match(ITEM_HREF)?.[1];
      if (!itemId || seen.has(itemId)) return;
      const img = a.querySelector('img');
      if (!img) return;
      seen.add(itemId);
      out.push({ a, href, itemId, img });
    });
    return out;
  }

  function parseCard(c) {
    const title = titleOf(c);
    const p = priceFromNpi(c.href) || priceFromText(c.a);
    const sold = c.a.textContent.match(/([\d.,]+\s*[KkMm]?\+?)\s*sold/)?.[1]?.trim() || '';
    return {
      itemId: c.itemId,
      productId: productIdOf(c),
      title,
      price: p.price ?? null,
      priceList: (p.priceList != null && p.priceList !== p.price) ? p.priceList : null,
      currency: p.currency || 'USD',
      sold,
      badges: badgesOf(c),
      url: 'https://www.aliexpress.com/item/' + c.itemId + '.html',
      image: imageOf(c.img)
    };
  }

  function pageMeta(count) {
    const storeId = location.pathname.match(/\/store\/(\d+)/)?.[1] || null;
    const storeName = (document.title.split(' - ')[0] || '').trim() || null;
    const params = new URLSearchParams(location.search);
    return {
      storeId,
      storeName,
      query: params.get('SearchText') || params.get('q') || null,
      sort: params.get('sortType') || params.get('shop_sortType') || null,
      count,
      url: location.href
    };
  }

  function extract() {
    const rows = cards().map(parseCard);
    return { meta: pageMeta(rows.length), products: rows };
  }

  // ---- output formats ------------------------------------------------------
  const TSV_COLS = ['title', 'price', 'priceList', 'currency', 'sold', 'badges', 'itemId', 'productId', 'url', 'image'];
  const cell = (v) => (v == null ? '' : String(v)).replace(/[\t\r\n]+/g, ' ').trim();

  function toTSV({ meta, products }) {
    const path = location.pathname;
    const scope = path.startsWith('/w/')
      ? 'search'
      : (path.startsWith('/store/')
        ? `store ${meta.storeId ?? '-'} "${meta.storeName ?? ''}"`
        : (meta.storeId ? `store ${meta.storeId} "${meta.storeName ?? ''}"` : 'search'));
    const head = `# aliexpress · ${scope}` +
      (meta.query ? ` · query "${meta.query}"` : '') +
      (meta.sort ? ` · sort ${meta.sort}` : '') +
      ` · ${meta.count} products`;
    const lines = [head, TSV_COLS.join('\t')];
    products.forEach(p => lines.push(TSV_COLS.map(k => cell(p[k])).join('\t')));
    return lines.join('\n');
  }

  // ---- debug ---------------------------------------------------------------
  function debugReport() {
    const cs = cards();
    const flagged = [];
    cs.forEach((c, idx) => {
      const p = parseCard(c);
      const issues = [];
      if (!p.title) issues.push('empty title (all title fallbacks empty)');
      if (p.price == null) issues.push('no price (no pdp_npi bare-number field and no $ in text)');
      if (!p.productId) issues.push('no productId (no logmap/data-* id or itemId fallback)');
      if (!p.image) issues.push('empty image (currentSrc/src/data-src/srcset all empty)');
      if (issues.length) {
        let html = c.a.outerHTML;
        if (html.length > 5000) html = html.slice(0, 5000) + `\n<!-- …truncated ${c.a.outerHTML.length - 5000} chars… -->`;
        flagged.push({ idx, itemId: c.itemId, issues, html });
      }
    });
    const allItemLinks = document.querySelectorAll('a[href*="/item/"]').length;
    const lines = [];
    lines.push('=== AliExpress Results Exporter — DEBUG ===');
    lines.push('exporter version: 1.3');
    lines.push('URL: ' + location.href);
    lines.push('a[href*="/item/"] total: ' + allItemLinks);
    lines.push('product cards (item link + <img>, deduped): ' + cs.length);
    lines.push('flagged (missing title/price/productId/image): ' + flagged.length);
    lines.push('');
    flagged.slice(0, 25).forEach((f, i) => {
      lines.push(`--- [${i + 1}] card #${f.idx} · itemId=${f.itemId} ---`);
      lines.push('issues: ' + f.issues.join('; '));
      lines.push('outerHTML:');
      lines.push(f.html);
      lines.push('');
    });
    if (!flagged.length) lines.push('No anomalies — every card parsed with title, price, productId and image.');
    return { text: lines.join('\n'), flaggedCount: flagged.length, total: cs.length };
  }

  // ---- clipboard + UI (shared shape with alibaba-chat-exporter) -------------
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch (_) {}
      ta.remove(); return ok;
    }
  }

  let toastEl;
  function toast(msg, bad) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      Object.assign(toastEl.style, { position: 'fixed', bottom: '76px', left: '20px', zIndex: 2147483647,
        padding: '8px 12px', borderRadius: '6px', font: '13px/1.4 system-ui, sans-serif',
        color: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,.25)', transition: 'opacity .3s', pointerEvents: 'none' });
      document.body.appendChild(toastEl);
    }
    toastEl.style.background = bad ? '#c0392b' : '#00820D';
    toastEl.textContent = msg; toastEl.style.opacity = '1';
    clearTimeout(toastEl._t); toastEl._t = setTimeout(() => { toastEl.style.opacity = '0'; }, 3000);
  }

  async function run(kind) {
    const data = extract();
    if (!data.products.length) { toast('No product results found on this page', true); return; }
    const out = kind === 'json' ? JSON.stringify(data, null, 2) : toTSV(data);
    const ok = await copyText(out);
    toast(ok ? `Copied ${data.products.length} products (${kind === 'json' ? 'JSON' : 'TSV'})` : 'Clipboard blocked — see console', !ok);
    if (!ok) { window.__aliExport = out; console.log('Clipboard blocked. Run: copy(window.__aliExport)'); }
  }

  async function runDebug() {
    const r = debugReport();
    const ok = await copyText(r.text);
    console.log(r.text);
    toast(ok ? `Debug copied — ${r.flaggedCount} flagged / ${r.total} cards` : 'Debug printed to console (clipboard blocked)', !ok);
    if (!ok) { window.__aliDebug = r.text; console.log('Clipboard blocked. Run: copy(window.__aliDebug)'); }
  }

  function makeBtn(label, cb, left, bg) {
    const b = document.createElement('button');
    b.textContent = label;
    Object.assign(b.style, { position: 'fixed', bottom: '20px', left: left + 'px', zIndex: 2147483647,
      padding: '8px 12px', borderRadius: '6px', border: 'none', cursor: 'pointer',
      font: '13px/1 system-ui, sans-serif', color: '#fff', background: bg, boxShadow: '0 2px 8px rgba(0,0,0,.25)' });
    b.addEventListener('click', cb);
    return b;
  }

  function inject() {
    if (document.getElementById('ali-results-tsv')) return;
    const tsv = makeBtn('📋 Copy TSV', () => run('tsv'), 20, '#ff6a00'); tsv.id = 'ali-results-tsv';
    const js = makeBtn('{ } JSON', () => run('json'), 140, '#555'); js.id = 'ali-results-json';
    const dbg = makeBtn('🐞 Debug', () => runDebug(), 230, '#8e44ad'); dbg.id = 'ali-results-dbg';
    document.body.append(tsv, js, dbg);
  }

  const ready = () => document.querySelector('a[href*="/item/"]');
  if (ready()) inject();
  else {
    const obs = new MutationObserver(() => { if (ready()) { inject(); obs.disconnect(); } });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 30000);
  }
})();
