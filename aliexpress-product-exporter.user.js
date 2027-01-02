// ==UserScript==
// @name         AliExpress Product Exporter
// @namespace    rnavarro.aliexpress.product
// @version      1.5
// @description  Copy an AliExpress product page (price, variants, shipping, specs, seller, description) as Markdown for pasting into a chat, or as JSON
// @author       rnavarro
// @match        https://www.aliexpress.com/item/*
// @match        https://www.aliexpress.com/i/*
// @match        https://www.aliexpress.us/item/*
// @match        https://www.aliexpress.us/i/*
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/rnavarro/tampermonkey_scripts/main/aliexpress-product-exporter.user.js
// @updateURL    https://raw.githubusercontent.com/rnavarro/tampermonkey_scripts/main/aliexpress-product-exporter.user.js
// @supportURL   https://github.com/rnavarro/tampermonkey_scripts/issues
// ==/UserScript==
(function () {
  'use strict';

  const VERSION = '1.5';
  // Together these must stay under the ~5 s a click keeps clipboard permission.
  const DESC_TIMEOUT_MS = 3000;
  const SHIPPING_WAIT_MS = 1200;

  // Class names on this page are build hashes and the DOM only shows the selected variant, so
  // nothing is scraped from the DOM. The page keeps its whole product payload in a React context
  // value, { data, skuModel, adjustModel, … }, which we read from the fiber tree on click:
  //   data        → raw modules as first loaded (PRODUCT_TITLE, PRICE, SKU, SHIPPING, …)
  //   skuModel    → live variant selection
  //   adjustModel → live shipping, refreshed by the page after a variant/quantity change
  //
  // SKU ids: always use the *Str fields. The numeric ones are above 2^53, so JSON.parse rounds
  // them onto a neighbouring variant (…499 becomes …500) and the prices come out wrong.
  //
  // The payload also holds buyer id, ship-to city and session tokens. Output is built from an
  // explicit list of fields, and Debug prints key names and types only. Never dump it raw.

  const urlItemId = () => location.pathname.match(/\/(?:item|i)\/(?:.*\/)?(\d+)\.html?/)?.[1] || null;
  const globalData = (data) => data?.GLOBAL_DATA?.globalData || {};
  const arr = (v) => (Array.isArray(v) ? v : []);

  // ---- page state ----------------------------------------------------------
  // The loading skeleton uses the same context with only HEADER_IMAGE_PC in it, so a context
  // counts as ready only once GLOBAL_DATA is there.
  function findRootFiber() {
    const el = document.getElementById('root');
    if (!el) return null;
    const container = el._reactRootContainer;
    if (container?._internalRoot?.current) return container._internalRoot.current;
    if (container?.current) return container.current;
    for (const k of Object.keys(el)) {
      if (k.startsWith('__reactContainer$')) {
        const fiber = el[k];
        return fiber?.stateNode?.current || fiber;
      }
    }
    return null;
  }

  function findState() {
    const root = findRootFiber();
    const id = urlItemId();
    const stack = root ? [root] : [];
    let first = null, steps = 0;
    while (stack.length && steps++ < 50000) {
      const f = stack.pop();
      const v = f.memoizedProps?.value;
      if (v?.data?.GLOBAL_DATA?.globalData) {
        if (!id || String(globalData(v.data).productId) === id) return v;
        first = first || v;
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    if (first) return first;
    const rp = window.runParams?.data;            // server-rendered variant of the page
    return rp?.GLOBAL_DATA ? { data: rp } : null;
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  async function waitForState(ms) {
    const end = Date.now() + ms;
    for (;;) {
      const s = findState();
      if (s || Date.now() > end) return s;
      await sleep(300);
    }
  }

  // After a variant or quantity change the page empties freightList and re-queries price and
  // shipping. Give that a moment so a quick click doesn't copy a half-updated product.
  async function settledState() {
    let s = await waitForState(1200);
    const end = Date.now() + SHIPPING_WAIT_MS;
    while (s?.adjustModel && !arr(s.adjustModel.freightList).length && Date.now() < end) {
      await sleep(150);
      s = findState();
    }
    return s;
  }

  // ---- text helpers --------------------------------------------------------
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const parseHtml = (h) => new DOMParser().parseFromString(String(h ?? ''), 'text/html');
  const stripHtml = (h) => clean(parseHtml(h).body.textContent);
  const absUrl = (u) => { try { return u ? new URL(u, location.origin).href : null; } catch (e) { return null; } };

  const BLOCK = /^(P|DIV|H[1-6]|UL|OL|LI|TABLE|TR|SECTION|ARTICLE|BLOCKQUOTE|PRE|HR|DL|DT|DD|FIGURE|CENTER)$/;

  // innerText on a document that was never rendered loses its line breaks, so walk it by hand.
  function htmlToText(body) {
    let out = '';
    // no break straight after a bullet, so <li><p>text</p></li> stays on one line
    const br = () => { if (out && !/(^|\n)(- )?\s*$/.test(out)) out += '\n'; };
    (function walk(node) {
      node.childNodes.forEach(n => {
        if (n.nodeType === 3) { out += n.nodeValue.replace(/\s+/g, ' '); return; }
        if (n.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.tagName)) return;
        if (n.tagName === 'BR') { out += '\n'; return; }
        if (n.tagName === 'IMG') {                 // a picture separates text, a small icon doesn't
          const w = parseInt(n.getAttribute('width'), 10);
          if (w > 0 && w < 50) out += ' '; else br();
          return;
        }
        const isCell = /^T[DH]$/.test(n.tagName);
        // Sellers often wrap the whole description in a one-cell table; that is layout, not data.
        const layoutCell = isCell && (n.parentNode.children.length === 1 || !!n.querySelector('table'));
        const block = layoutCell || BLOCK.test(n.tagName);
        if (block) br();
        if (n.tagName === 'LI') out += '- ';
        if (isCell && !layoutCell) {
          if (n.previousElementSibling) out += ' | ';
          out += htmlToText(n).replace(/\n/g, ' ');
          return;
        }
        walk(n);
        if (block) br();
      });
    })(body);
    return out.split('\n').map(clean).filter(l => l && l !== '-').join('\n');
  }

  // ---- description (separate CORS-open HTML document) ------------------------
  const descCache = new Map();
  function loadDescription(url) {
    if (!url) return Promise.resolve({ text: '', images: [], error: 'page gave no description URL' });
    if (!descCache.has(url)) {
      const p = (async () => {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const body = parseHtml(await res.text()).body;
        const images = [...body.querySelectorAll('img')]
          .map(i => absUrl(i.getAttribute('src') || i.getAttribute('data-src'))).filter(Boolean);
        return { text: htmlToText(body), images: [...new Set(images)], error: null };
      })().catch(e => {
        descCache.delete(url);                    // let the next click retry
        return { text: '', images: [], error: e.message || String(e) };
      });
      descCache.set(url, p);
    }
    return Promise.race([
      descCache.get(url),
      sleep(DESC_TIMEOUT_MS).then(() => ({ text: '', images: [], error: 'timed out, click again to retry' }))
    ]);
  }

  // ---- parsing -------------------------------------------------------------
  // "14:10;5:361386" → { options: [{ name: 'Color', value: 'only FC200' }, …], image }
  function variantOptions(path, properties) {
    let image = null;
    const options = String(path || '').split(';').filter(Boolean).map(pair => {
      const [pid, vid] = pair.split('#')[0].split(':');
      const prop = properties.find(p => String(p.skuPropertyId) === pid);
      const val = arr(prop?.skuPropertyValues).find(v => String(v.propertyValueIdLong ?? v.propertyValueId) === vid);
      image = image || absUrl(val?.skuPropertyImagePath);
      return {
        name: clean(prop?.skuPropertyName) || pid,
        // propertyValueName is the stock colour ("Red"); the display name is what the seller typed
        value: clean(val?.propertyValueDisplayName || val?.propertyValueDefinitionName || val?.propertyValueName) || vid
      };
    });
    return { options, image };
  }

  function parseVariants(state) {
    const { data, skuModel } = state;
    const sku = data.SKU || {};
    const prices = data.PRICE?.skuIdStrPriceInfoMap || {};
    const live = skuModel?.selectedSku;
    // With a live model, an empty selection really means nothing is picked.
    const selectedId = live?.skuId || sku.selectedSkuIdStr;
    return arr(sku.skuPaths).map(p => {
      const id = p.skuIdStr;
      const price = prices[id] || {};
      const selected = !!id && String(selectedId) === id;
      return {
        skuId: id,
        ...variantOptions(p.path || p.skuAttr, arr(sku.skuProperties)),
        price: clean((selected && live?.skuCurrentPrice) || price.salePriceString || price.originalPrice?.formatedAmount) || null,
        listPrice: clean((selected && live?.skuOriginalPrice) || price.originalPrice?.formatedAmount) || null,
        discount: clean((selected && live?.skuDiscount) || price.discount) || null,
        stock: p.skuStock ?? null,
        available: p.salable !== false,
        selected
      };
    });
  }

  function parseShipping(state) {
    const live = state.adjustModel;
    let list = live ? arr(live.freightList) : arr(state.data.SHIPPING?.originalLayoutResultList);
    // The page itself keeps showing selectedFreight while the list is being refreshed.
    // It may still be the quote for the previous variant, so mark it.
    const stale = !list.length && !!live?.selectedFreight;
    if (stale) list = [live.selectedFreight];
    const chosen = live?.selectedFreight?.bizData?.deliveryOptionCode || state.data.SHIPPING?.selectedDeliveryOptionCode;
    const layoutText = (rows) => arr(rows).map(r => arr(r).map(c => stripHtml(c?.content)).filter(Boolean).join(' ')).filter(Boolean);
    const layoutSummary = (o) => [...new Set([
      ...layoutText(o?.titleLayout),
      ...layoutText(o?.contentLayout),
      ...layoutText(o?.unreachableLayout),
      ...layoutText(o?.additionLayout),
      ...layoutText(o?.tableTitleLayout),
      ...layoutText(o?.tableHeadLayout),
      ...layoutText(o?.tableContentLayout),
      ...layoutText(o?.tableOthersLayout)
    ])].join('; ') || null;
    return list.map(o => {
      const b = o?.bizData || {};
      return {
        carrier: clean(b.deliveryProviderName || b.company) || null,
        cost: b.shippingFee === 'free' ? 'Free' : clean(b.formattedAmount) || null,
        etaFrom: b.displayEtaMinDate || null,
        etaTo: b.displayEtaMaxDate || b.deliveryDate || null,
        daysMin: b.deliveryDayMin ?? null,
        daysMax: b.deliveryDayMax ?? null,
        shipsFrom: b.shipFrom || null,
        summary: layoutSummary(o),
        unreachable: !!b.unreachable,
        selected: b.deliveryOptionCode ? b.deliveryOptionCode === chosen : list.length === 1,
        stale
      };
    });
  }

  function parseCoupons(state) {
    const block = state.adjustModel?.couponBlock || state.data.COUPON_BLOCK_PC;
    return [...new Set(arr(block?.upperCouponBlockViewList).map(c => stripHtml(c?.text)).filter(Boolean))];
  }

  function parseProduct(state) {
    const d = state.data;
    const g = globalData(d);
    const shop = d.SHOP_CARD_PC || {};
    const rating = d.PC_RATING || {};
    const id = String(g.productId || urlItemId() || '');
    const storeUrl = absUrl(shop.sellerInfo?.storeURL);
    return {
      title: clean(d.PRODUCT_TITLE?.text || g.subject),
      productId: id,
      url: location.origin + (location.pathname.startsWith('/i/') ? '/i/' : '/item/') + id + '.html',
      currency: g.currencyCode || null,
      sold: clean(rating.otherText) || null,
      rating: rating.rating ? String(rating.rating) : null,
      reviewCount: rating.totalValidNum ?? null,
      promo: stripHtml((state.adjustModel?.interestPoints || d.INTEREST_POINTS)?.content) || null,
      coupons: parseCoupons(state),
      returns: clean(d.AFTER_SALE_SERVICE_BLOCK?.title) || null,
      variants: parseVariants(state),
      shipping: parseShipping(state),
      specs: arr(d.PRODUCT_PROP_PC?.showedProps)
        .map(p => ({ name: clean(p.attrName), value: clean(p.attrValue) })).filter(p => p.name),
      seller: {
        name: clean(shop.storeName || g.storeName) || null,
        url: storeUrl,
        country: shop.sellerInfo?.countryCompleteName || null,
        openedOn: shop.sellerInfo?.formatOpenTime || null,
        stats: arr(shop.benefitInfoList).map(b => ({ name: clean(b.title), value: clean(b.value) })).filter(b => b.name)
      },
      manual: absUrl(d.DESC?.instructionInfo?.mediaUrl),
      images: arr(d.HEADER_IMAGE_PC?.imagePathList).map(absUrl).filter(Boolean),
      video: absUrl(d.HEADER_IMAGE_PC?.productVideo?.videoPlayInfo?.webUrl)
    };
  }

  // ---- output formats ------------------------------------------------------
  const cell = (v) => clean(v).replace(/\|/g, '\\|');
  const variantName = (v) => v.options.map(o => o.value).join(' / ') || 'single option';
  const numPrice = (s) => { const m = String(s || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : null; };
  const priceRange = (vs) => {
    const ps = vs.map(v => numPrice(v.price)).filter(x => x != null);
    if (!ps.length) return 'price unknown';
    const lo = Math.min(...ps), hi = Math.max(...ps);
    return lo === hi ? `$${lo.toFixed(2)}` : `$${lo.toFixed(2)}–$${hi.toFixed(2)}`;
  };

  // One line per value of the first option axis (usually Color), so the cheap/expensive
  // options and what each includes are readable without scanning the full variant table.
  function variantSummary(variants) {
    const first = variants[0]?.options[0]?.name || 'Option';
    const shipIdx = variants[0]?.options.findIndex(o => /^ships?\s*from$/i.test(o.name)) ?? -1;
    const shipName = shipIdx >= 0 ? variants[0].options[shipIdx].name : null;
    const isUS = (v) => /^(united states|us|usa)$/i.test(v.options[shipIdx]?.value || '');
    const byFirst = new Map();
    variants.forEach(v => {
      const k = v.options[0]?.value || '(none)';
      if (!byFirst.has(k)) byFirst.set(k, []);
      byFirst.get(k).push(v);
    });
    const groupBySecond = (list) => {
      const m = new Map();
      list.forEach(v => {
        const k2 = v.options[1]?.value || '(none)';
        if (!m.has(k2)) m.set(k2, []);
        m.get(k2).push(v);
      });
      return m;
    };
    const out = [`## Options by ${first}`, ''];
    for (const [k, vs] of byFirst) {
      const avail = vs.filter(v => v.available);
      const secondName = vs[0]?.options[1]?.name;
      const detail = secondName
        ? [...groupBySecond(avail)].map(([k2, vs2]) => `${k2} ${priceRange(vs2)}`).join(', ')
        : '';
      // The main range spans every Ships From location, so add a compact US-only price hint.
      let usHint = '';
      if (shipIdx > 0) {
        const usAvail = avail.filter(isUS);
        if (usAvail.length && usAvail.length < vs.length) {
          const usDetail = secondName && secondName !== shipName
            ? [...groupBySecond(usAvail)].map(([k2, vs2]) => `${k2} ${priceRange(vs2)}`).join(', ')
            : priceRange(usAvail);
          usHint = ` (US: ${usDetail})`;
        }
      }
      out.push(`- **${k}** — ${priceRange(vs)}${usHint}${detail ? `; ${secondName}: ${detail}` : ''} (${avail.length}/${vs.length} variants available)`);
    }
    return out;
  }

  // Sort by option axis so the same Color/Magnification/Ships From groups sit together.
  function sortedVariants(variants) {
    return [...variants].sort((a, b) => {
      const n = Math.max(a.options.length, b.options.length);
      for (let i = 0; i < n; i++) {
        const x = a.options[i]?.value || '', y = b.options[i]?.value || '';
        if (x !== y) return x.localeCompare(y, undefined, { numeric: true });
      }
      return 0;
    });
  }

  function priceText(v) {
    let s = v.price || 'price unknown';
    if (v.listPrice && v.listPrice !== v.price) s += ` (list ${v.listPrice}${v.discount ? ', ' + v.discount : ''})`;
    return s;
  }

  function shippingLine(s) {
    const suffix = s.stale ? ' (page was still updating, may be for the previously selected variant)' : '';
    if (s.unreachable) {
      return `${s.summary || "cannot be shipped to this address"}${s.shipsFrom ? ` (ships from ${s.shipsFrom})` : ''}${suffix}`;
    }
    const eta = s.etaFrom && s.etaTo && s.etaFrom !== s.etaTo ? `${s.etaFrom} to ${s.etaTo}` : (s.etaTo || s.etaFrom);
    const days = s.daysMin != null && s.daysMax != null ? `${s.daysMin}-${s.daysMax} days` : null;
    const parts = [
      [s.cost, s.carrier && `via ${s.carrier}`].filter(Boolean).join(' '),
      [eta && `arrives ${eta}`, days && `(${days})`].filter(Boolean).join(' '),
      s.shipsFrom && `ships from ${s.shipsFrom}`
    ].filter(Boolean);
    const base = parts.join(', ');
    return (base && s.summary ? `${base} (${s.summary})` : base || s.summary || 'details unavailable') + suffix;
  }

  // One photo usually covers several variants (every size of one colour), so list each photo once,
  // named by the options those variants have in common.
  function variantPhotos(variants) {
    const byImage = new Map();
    variants.filter(v => v.image).forEach(v => byImage.set(v.image, [...(byImage.get(v.image) || []), v]));
    return [...byImage].map(([url, vs]) => {
      const shared = vs[0].options.map(o => o.value).filter((val, i) => vs.every(v => v.options[i]?.value === val));
      return { url, name: shared.join(' / ') || vs.map(variantName).join(', ') };
    });
  }

  const imageKey = (u) => u.split('?')[0];

  function toMarkdown(p) {
    const out = [`# ${p.title}`, '', p.url, ''];
    const add = (label, value) => { if (value) out.push(`- **${label}:** ${value}`); };
    const sel = p.variants.find(v => v.selected) || (p.variants.length === 1 ? p.variants[0] : null);

    if (sel) add('Price', priceText(sel) + (p.variants.length > 1 ? `, selected: ${variantName(sel)}` : ''));
    else if (p.variants.length) add('Price', 'no variant selected, see table');
    if (sel && p.variants.length > 1) {
      const selParts = [sel.price || 'price unknown'];
      if (sel.listPrice && sel.listPrice !== sel.price) {
        selParts.push(`list ${sel.listPrice}`);
        if (sel.discount) selParts.push(sel.discount);
      }
      selParts.push(sel.available ? `${sel.stock} in stock` : 'unavailable');
      add('Selected', `${sel.options.map(o => `${o.name}=${o.value}`).join(' / ')} — ${selParts.join(', ')}`);
    }
    if (sel && p.variants.length === 1) add('Stock', sel.available ? sel.stock : 'unavailable');
    add('Promo', p.promo);
    add('Coupons', p.coupons.join('; '));
    add('Sold', p.sold?.replace(/\s*sold$/i, ''));
    add('Rating', p.reviewCount ? `${p.rating || '?'} (${p.reviewCount} reviews)` : (p.reviewCount === 0 ? 'no reviews yet' : p.rating));
    if (p.shipping.length === 1) add('Shipping', shippingLine(p.shipping[0]));
    else if (!p.shipping.length) add('Shipping', 'not shown on the page');
    add('Returns', p.returns);

    const s = p.seller;
    add('Seller', [
      s.url ? `[${s.name || 'store'}](${s.url})` : s.name,
      s.country,
      s.openedOn && `open since ${s.openedOn}`,
      ...s.stats.map(b => `${b.name.replace(/^#\s*/, '')}: ${b.value}`)
    ].filter(Boolean).join(', '));
    add('Manual', p.manual);

    if (p.shipping.length > 1) {
      out.push('', '## Shipping options', '');
      p.shipping.forEach(o => out.push(`- ${shippingLine(o)}${o.selected ? ' **(selected)**' : ''}`));
    }
    if (p.variants.length > 1) {
      const names = p.variants[0].options.map(o => o.name).join(' / ') || 'Option';
      out.push('', ...variantSummary(p.variants), '', '## Variants', '', `| ${cell(names)} | Price | List price | Stock |`, '| --- | --- | --- | --- |');
      sortedVariants(p.variants).forEach(v => out.push(
        `| ${cell(variantName(v))}${v.selected ? ' **(selected)**' : ''} | ${cell(v.price)} | ${cell(v.listPrice)} | ${v.available ? cell(v.stock) : 'unavailable'} |`));
      const gone = p.variants.filter(v => !v.available).length;
      if (gone) out.push('', `${gone} of ${p.variants.length} variants unavailable (shown above).`);
    }
    const photos = variantPhotos(p.variants);
    if (photos.length) {
      out.push('', 'Variant photos:');
      photos.forEach(x => out.push(`- ${x.name}: ${x.url}`));
    }
    if (p.images.length) {
      out.push('', `## Product images (${p.images.length})`, '');
      p.images.forEach(u => out.push(`- ${u}`));
    }
    if (p.specs.length) {
      out.push('', '## Specs', '');
      p.specs.forEach(x => out.push(`- ${x.name}: ${x.value}`));
    }
    out.push('', '## Description', '');
    if (p.description.error) out.push(`_Description could not be loaded (${p.description.error})._`);
    else out.push(p.description.text || '_No text in the description._');
    const listed = new Set(p.images.map(imageKey));
    const descImages = p.description.images.filter(u => !listed.has(imageKey(u)));
    if (descImages.length) {
      out.push('', `Description images (${descImages.length} not listed above, may contain specs):`);
      descImages.forEach(u => out.push(`- ${u}`));
    }
    return out.join('\n') + '\n';
  }

  // ---- debug ---------------------------------------------------------------
  // Key names and types only, no values, so the report is safe to paste into a public issue.
  function shape(v, depth) {
    if (Array.isArray(v)) return v.length ? `[${v.length} × ${shape(v[0], depth - 1)}]` : '[]';
    if (v && typeof v === 'object') {
      if (depth <= 0) return '{…}';
      const keys = Object.keys(v);
      return '{ ' + keys.slice(0, 40).map(k => `${/^\d+$/.test(k) ? '<id>' : k}: ${shape(v[k], depth - 1)}`).join(', ') +
        (keys.length > 40 ? ', …' : '') + ' }';
    }
    return v === null ? 'null' : typeof v;
  }

  // Modules that are either exported or known to hold nothing worth exporting. Anything else gets
  // named in the report, so a new kind of page section doesn't go unnoticed.
  const KNOWN_MODULES = new Set(('POPUP HEADER_IMAGE_PC PC_RATING QUANTITY_PC INTEREST_POINTS PRICE_EXTEND SHIPPING DESC ' +
    'TRAFFIC_IDENTIFY AFTER_SALE_SERVICE_BLOCK PRODUCT_PROP_PC SUSTAINABILITY_SERVICE_BLOCK GLOBAL_DATA PRICE ' +
    'SELLING_POINT_PC WISHLIST SHOP_CARD_PC RECOMMEND_PC BOTTOM_BAR_PC MIND PRODUCT_TITLE ' +
    'PERSONAL_INFORMATION_SECURITY INSTALLMENT COUPON_BLOCK_PC SKU DELIVERY_GUARANTEE_SERVICE').split(' '));

  async function debugReport() {
    const lines = ['=== AliExpress Product Exporter: DEBUG ===', 'exporter version: ' + VERSION,
      'URL: ' + location.origin + location.pathname];
    const rootEl = document.getElementById('root');
    lines.push('#root: ' + !!rootEl + ' · _reactRootContainer: ' + !!rootEl?._reactRootContainer +
      ' · react keys: ' + (Object.keys(rootEl || {}).map(k => k.replace(/\$.*/, '$…')).join(', ') || 'none') +
      ' · runParams.data: ' + !!window.runParams?.data);
    const state = await settledState();
    if (!state) {
      lines.push('Product data NOT found in the page.');
      return { text: lines.join('\n'), flagged: 1 };
    }
    const p = parseProduct(state);
    p.description = await loadDescription(state.data.DESC?.pcDescUrl);
    const checks = [
      ['title', p.title, 'PRODUCT_TITLE'],
      ['variants', p.variants.length, 'SKU'],
      ['price on every variant', p.variants.every(v => v.price), 'PRICE'],
      ['name on every option', p.variants.every(v => v.options.every(o => !/^\d+$/.test(o.name))), 'SKU'],
      ['variant photos', !state.data.SKU?.hasSkuImage || p.variants.some(v => v.image), 'SKU'],
      ['shipping', p.shipping.length, 'SHIPPING'],
      ['shipping cost', p.shipping.every(s => s.cost), 'SHIPPING'],
      ['coupons', !state.data.COUPON_BLOCK_PC || p.coupons.length, 'COUPON_BLOCK_PC'],
      ['coupon prices (not supported yet)', !Object.values(state.data.PRICE?.skuIdStrPriceInfoMap || {}).some(x => x?.couponPrice), 'PRICE'],
      ['specs', p.specs.length, 'PRODUCT_PROP_PC'],
      ['seller', p.seller.name, 'SHOP_CARD_PC'],
      ['images', p.images.length, 'HEADER_IMAGE_PC'],
      ['description', !p.description.error, 'DESC']
    ];
    const missing = checks.filter(c => !c[1]);
    const unknown = Object.keys(state.data).filter(k => !KNOWN_MODULES.has(k));
    lines.push('context keys: ' + Object.keys(state).join(', '));
    lines.push('modules: ' + Object.keys(state.data).join(', '));
    lines.push(`counts: ${p.variants.length} variants, ${p.shipping.length} shipping, ${p.specs.length} specs, ` +
      `${p.description.text.length} description chars, ${p.description.images.length} description images`);
    lines.push('missing: ' + (missing.map(c => c[0]).join(', ') || 'nothing'));
    lines.push('unrecognised modules: ' + (unknown.join(', ') || 'none'));
    if (p.description.error) lines.push('description error: ' + p.description.error);
    [...new Set([...missing.map(c => c[2]), ...unknown])].forEach(m => lines.push('', `--- ${m} shape ---`, shape(state.data[m], 5)));
    return { text: lines.join('\n'), flagged: missing.length + unknown.length };
  }

  // ---- clipboard + UI (shared shape with the other exporters) ----------------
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
    const state = await settledState();
    if (!state) { toast('Product data not found. Wait for the page to load, or use Debug', true); return; }
    const p = parseProduct(state);
    p.description = await loadDescription(state.data.DESC?.pcDescUrl);
    const out = kind === 'json' ? JSON.stringify(p, null, 2) : toMarkdown(p);
    const ok = await copyText(out);
    if (!ok) {
      window.__aliProduct = out;
      console.log('Clipboard blocked. Run: copy(window.__aliProduct)');
      toast('Clipboard blocked, see console', true);
    } else if (p.description.error) toast('Copied without description: ' + p.description.error, true);
    else toast(`Copied product (${kind === 'json' ? 'JSON' : 'Markdown'}, ${p.variants.length} variant${p.variants.length === 1 ? '' : 's'})`);
  }

  async function runDebug() {
    const r = await debugReport();
    const ok = await copyText(r.text);
    console.log(r.text);
    toast(ok ? `Debug copied, ${r.flagged} flagged` : 'Debug printed to console (clipboard blocked)', !ok);
  }

  function makeBtn(id, label, cb, left, bg) {
    const b = document.createElement('button');
    b.id = id; b.textContent = label;
    Object.assign(b.style, { position: 'fixed', bottom: '20px', left: left + 'px', zIndex: 2147483647,
      padding: '8px 12px', borderRadius: '6px', border: 'none', cursor: 'pointer',
      font: '13px/1 system-ui, sans-serif', color: '#fff', background: bg, boxShadow: '0 2px 8px rgba(0,0,0,.25)' });
    b.addEventListener('click', cb);
    return b;
  }

  if (document.getElementById('ali-product-md')) return;
  document.body.append(
    makeBtn('ali-product-md', '📋 Copy product', () => run('md'), 20, '#ff6a00'),
    makeBtn('ali-product-json', '{ } JSON', () => run('json'), 165, '#555'),
    makeBtn('ali-product-dbg', '🐞 Debug', () => runDebug(), 255, '#8e44ad'));

  // Fetch the description ahead of time so a click can copy straight away.
  waitForState(30000).then(s => { if (s) loadDescription(s.data.DESC?.pcDescUrl); });
})();
