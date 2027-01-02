// ==UserScript==
// @name         AliExpress Results Exporter
// @namespace    rnavarro.aliexpress.results
// @version      1.5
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
  //               Top Brand, …), plus attribute/class detection for the Choice badge
  //               (img alt/title, aria-label, title, class names matching /choice/i)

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

  // A trailing "· <tag>" segment that is a spec/material/colour/brand tag rather
  // than part of the product title (e.g. "· High Definition · Metal", "· 4K UHD").
  const SPEC_TAG_RE = /^(?:high\s+definition|full\s+hd|hd|fhd|uhd|4k|8k|1080p|720p|metal|metallic|aluminum|aluminium|stainless\s+steel|steel|iron|plastic|abs|silicone|leather|pu\s+leather|cotton|nylon|polyester|wool|wooden|wood|glass|ceramic|rubber|carbon\s+fiber|titanium|portable|foldable|lightweight|compact|mini|small|large|heavy\s+duty|waterproof|water\s+resistant|dustproof|shockproof|wireless|wired|bluetooth|wifi|smart|led|lcd|oled|usb(?:\s*c)?|type[\s-]?c|rechargeable|gaming|rgb|3d|noise\s+cancell?ing|noise\s+cancellation|pink|black|white|red|blue|green|yellow|purple|orange|grey|gray|silver|gold|rose\s+gold|beige|brown|clear|transparent|multicolor|colorful|sale|superdeals?)\b|(?:\d+(?:\.\d+)?\s*(?:x|mm|cm|m|in|inch|inches|w|v|mah|gb|tb|pcs?|pack))\b/i;
  const COMMON_CAPS = new Set(['USB', 'HDMI', 'LED', 'LCD', 'OLED', 'TV', 'PC', 'GPS', 'SIM', 'SD', 'TF', 'AUX', 'RGB', 'UHD', 'FHD', 'HD', 'QC', 'PD', 'DIY', 'OEM', 'ODM', 'IOS', 'APP']);

  function looksLikeTailTag(seg) {
    const t = String(seg || '').trim();
    if (!t || t.length > 28) return false;
    if (SPEC_TAG_RE.test(t)) return true;
    // Brand-like short token: all caps / digits (KUAIQU) or a model code.
    if (/^[A-Z0-9][A-Z0-9&+\-]{2,}$/.test(t) && /[A-Z]/.test(t)) return true;
    return false;
  }

  // Strip a trailing brand word: an all-caps brand token, or a word repeated from
  // earlier in the title (e.g. "KUAIQU Headphones KUAIQU").
  function stripTrailingBrandWord(s) {
    const m = s.match(/\s+([A-Za-z][A-Za-z0-9&+\-]{2,})$/);
    if (!m) return s;
    const word = m[1];
    const before = s.slice(0, m.index).trim();
    if (!before) return s;
    const firstWord = (before.match(/^([A-Za-z][A-Za-z0-9&+\-]*)/) || [])[1] || '';
    const isDup = before.toLowerCase().split(/[^a-z0-9&+-]+/).includes(word.toLowerCase());
    const allCapsBrand = word.length >= 4 && word === word.toUpperCase() && /[A-Z]/.test(word) && !COMMON_CAPS.has(word);
    const dupBrand = isDup && (word.toLowerCase() === firstWord.toLowerCase() || allCapsBrand);
    if (allCapsBrand || dupBrand) return before;
    return s;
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
    // Rating chips such as 4.9(73) or 5(1.2K).
    s = s.replace(/\b\d(?:\.\d)?\s*\(\d[\d.,]*\s*[KkMm]?\)/g, ' ');
    // Strip trailing "· <spec/brand>" segments starting at the first tag-like segment,
    // while keeping earlier "·" separators that belong to the real title.
    s = s.replace(/\s*·\s*$/, '');
    const parts = s.split(/\s*·\s*/);
    if (parts.length > 1) {
      let cut = parts.length;
      for (let i = 1; i < parts.length; i++) {
        if (looksLikeTailTag(parts[i])) { cut = i; break; }
      }
      if (cut < parts.length) s = parts.slice(0, cut).join(' · ');
    }
    s = s.replace(/(?:\s*Free\s+shipping)+\s*$/gi, ' ');
    s = stripTrailingBrandWord(s.replace(/\s+/g, ' ').trim());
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
    [/^fastest\s+delivery(?:\s+in\s+(\d+)\s+days?)?$/i, (m) => m[1] ? `Fastest delivery in ${m[1]} days` : 'Fastest delivery'],
    [/^lowest\s+price\s+in\s+90\s+days$/i, 'Lowest price in 90 days'],
    [/^super\s*deals?$/i, 'SuperDeals'],
    [/^sale$/i, 'Sale'],
    [/\bwith\s+no\s+interest\b/i, 'Installment'],
    [/^save\s+(?:US\s*)?\$\s?([\d,.]+)/i, (m) => `Save $${m[1]}`],
    [/^new\s+arrival$/i, 'New arrival']
  ];

  // Nearest ancestor that still represents a single product card (stops before the grid).
  function badgeCardRoot(c) {
    let root = c.a, p = c.a.parentElement;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      if (p.querySelectorAll('a[href*="/item/"]').length > 1) break;
      root = p;
    }
    return root;
  }

  function badgesOf(c) {
    const out = [], seen = new Set();
    const add = (tag) => { if (!seen.has(tag)) { seen.add(tag); out.push(tag); } };
    const title = titleOf(c);
    const els = c.a.querySelectorAll('span, div, i, b, em, strong, p, li, s');
    for (const el of els) {
      if (el.children.length) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 60 || txt === title) continue;
      for (const [re, label] of BADGE_PATTERNS) {
        const m = txt.match(re);
        if (!m) continue;
        add(typeof label === 'function' ? label(m) : label);
      }
    }
    // Choice is usually an icon rather than text: check attributes and class names on the
    // anchor and its card ancestors/descendants. Skip values that are the product title.
    const root = badgeCardRoot(c);
    const nodes = [root, ...root.querySelectorAll('*')];
    if (!nodes.includes(c.a)) nodes.push(c.a);
    for (const el of nodes) {
      for (const attr of ['alt', 'title', 'aria-label']) {
        const val = (el.getAttribute(attr) || '').replace(/\s+/g, ' ').trim();
        if (val && val !== title && /\bchoice\b/i.test(val)) add('Choice');
      }
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls && /choice/i.test(cls)) add('Choice');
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
    lines.push('exporter version: 1.5');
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
