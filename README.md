# tampermonkey_scripts

Personal userscripts for [Tampermonkey](https://www.tampermonkey.net/). Public repo, so scripts install and auto-update straight from their raw URL.

## Scripts

### `alibaba-chat-exporter.user.js`

Adds three floating buttons to the Alibaba message center (`message.alibaba.com`):

- **📋 Copy chat** — copies the current conversation as a clean Markdown transcript.
- **{ } JSON** — copies the same conversation as a structured JSON array (one object per message: sender, direction, timestamp, type, text, quote, product/file/video payloads).
- **🐞 Debug** — copies the raw `outerHTML` of any message the parser couldn't fully classify (empty product-card title, unmatched wrapper, missing file/video fields), plus a type census. Paste that into an issue when a new message shape needs handling.

Messages are read straight from the live DOM (`.message-item-wrapper`), sorted chronologically by `sendTime`. Your own messages are labelled via the `SELF_NAME` constant at the top of the script — edit that one string to change it. The three buttons are fixed to the **bottom-left** of the page (offsets in `makeBtn`) to stay clear of the supplier chatbot on the right.

**Message types handled** (verified via the 🐞 Debug census, which flags anything unclassified):

| Type | Source in DOM | Output |
| --- | --- | --- |
| text | `.session-rich-content.text` | plain text; `<br>` → newline; emoji `<img>` → `:name:` |
| reply quote | `.quote-container` | Markdown blockquote above the message |
| image | `.session-rich-content.media > img` (messageType 60) | `🖼️ Image` + URL |
| video | `.session-rich-content.media > video` | `🎬 Video` + src |
| file | `.inquiry-file-item` (`data-query`) | `📎 name (size)` + download URL |
| product card | `.session-rich-content.card` (cardType 2000) | title (line-clamp span), price, productId (`extBizId`) |
| requirement card | same, cardType 2111 | title (longest non-price span), price, productId (from `data-original`) |
| recalled | `.revert-msg` | `_… recalled a message._` |
| system / skipped | `.session-security-content`, `.sys-dx`, `.item-system-notice` | dropped (order-protection banner, payment prompt, address notice) |

The `[img]` you may see inside a **quote preview** is an Alibaba limitation: when a message replies to an image, the platform only stores `[img]` as the quoted snippet, so there's no URL to recover there. The image messages themselves are captured fine.

### `aliexpress-results-exporter.user.js`

Adds three floating buttons (bottom-left) to AliExpress **store all-items** and **search** result pages (`aliexpress.com`/`.us` `/store/*` and `/w/*`):

- **📋 Copy TSV** — copies the visible product results as tab-separated rows (one product per line: title, price, list price, currency, sold, badges, itemId, productId, url, image), preceded by a `#` meta line (search or store id/name, query, sort, count). TSV is the default because it's the leanest lossless format for pasting a grid of results into another tool — no per-row key repetition (JSON) and no comma-escaping (AliExpress titles are full of commas).
- **{ } JSON** — the same data as `{ meta, products }`.
- **🐞 Debug** — dumps the `outerHTML` of any card missing a title, price, or productId, plus a census (total `/item/` links vs. deduped product cards). Paste into an issue when AliExpress changes a card shape.

These cards carry **no stable class names** (class-less `<div>`s with inline styles), so the parser anchors on structural signals: `a[href*="/item/"]` for the card, `/item/(\d+).html` for the itemId, the `utlogmap` attribute's `x_object_id` for the canonical productId, `img[alt]` for the full title, `img[src]` for the image, the `"N sold"` text, and the `pdp_npi` href param for both list and sale price. When a card is sparse, it falls back: title `img[alt]` → `img[title]` → `a[title]` → card text with price/"sold" stripped; image `currentSrc` → `src` → `data-src` → first `srcset` URL; productId to a `utlogmap` on the anchor's parent card element. The `badges` column (Free shipping, US stock, Choice, Top Brand, …) is **experimental**: it matches short badge text inside the card because there is no stable badge markup.

Results are read from the **currently loaded** DOM. AliExpress lazy-loads and paginates the grid, so scroll to bring the products you want into the page (and page through, if needed) before clicking — the exporter captures whatever cards are present at click time.

### `aliexpress-product-exporter.user.js`

Adds three floating buttons (bottom-left) to AliExpress **product** pages (`aliexpress.com`/`.us` `/item/*`):

- **📋 Copy product** copies the product as Markdown, ready to paste into a chat: price, promo, coupons, sold count, rating, shipping, returns, seller, every variant with its price and stock, specs, the full description text, and image URLs (variant photos, gallery, description).
- **{ } JSON** copies the same fields as structured JSON, plus the video URL.
- **🐞 Debug** copies a report of which fields are missing and the shape (key names and types, no values) of the modules they come from. It also names any page section the script doesn't recognise.

Nothing is scraped from the DOM: class names are build hashes, and the DOM only shows the selected variant. The script reads the product payload the page already holds in React (`#root._reactRootContainer`, walking to the context value that has `data.GLOBAL_DATA`). The selected variant and shipping come from the live state, so pick the variant you want before clicking. The description is a separate document, fetched from `DESC.pcDescUrl`.

- **Variant ids:** use only the `*Str` fields. The numeric ids are above 2^53, so JavaScript rounds them onto a neighbouring variant with a different price.
- **Privacy:** the raw payload also contains the buyer id, ship-to city and session tokens. Output is built from an explicit field list; never copy the payload wholesale. HAR captures of these pages hold the same data and must not be committed.
- **Not included:** review text, only the rating and review count.

## Building a new script

Every scraper here is built the same way: dump the live DOM, design selectors against real markup, then bake a **🐞 Debug** button into the script so future breakage self-reports.

To cold-start a script for a new site, use [`dev/dom-recon.js`](dev/dom-recon.js) — a paste-into-console snippet (not a userscript). Open the target page with the results visible, open DevTools (F12) → Console, paste the whole file, and it copies:

- the page URL and title,
- the most-repeated element containers (the repeated element is almost always the "result" row/card), ranked by count,
- the full `outerHTML` of the single best candidate.

Hand that output over and it becomes the selector map for the new script. Once the script exists, its own 🐞 Debug button takes over this role — flagging any item it couldn't classify, so new page shapes surface instead of silently dropping.

## Install

Open the raw URL in a browser that has Tampermonkey installed — it intercepts any `.user.js` URL and shows the install page:

```
https://raw.githubusercontent.com/rnavarro/tampermonkey_scripts/main/alibaba-chat-exporter.user.js
```

Each script's `@downloadURL`/`@updateURL` headers point at that same raw file on `main`, so Tampermonkey **auto-updates** it on its normal check schedule. To pull an update immediately: Tampermonkey dashboard → **Utilities** → *Check for userscript updates*, or right-click the script → *Check for updates*.

If you previously pasted a script by hand, delete that manual copy so it doesn't inject alongside the URL-installed one.

## Update workflow (required)

`main` is protected by a global pre-commit guard — **no direct commits to `main`**. Bring every change in through a branch and a merge.

1. Branch off `main`:
   ```bash
   git switch main && git pull
   git switch -c fix/<short-name>      # or feat/…, docs/…
   ```
2. Make the change. **If you touched a `.user.js` file, bump its `@version` header** (e.g. `1.1` → `1.2`) — Tampermonkey only pulls an update when the remote `@version` is higher than the installed one. No bump means clients never see the change.
3. Commit on the branch, then merge into `main` (merges are allowed; direct commits are not):
   ```bash
   git switch main
   git merge --no-ff fix/<short-name>
   git push
   ```
4. Delete the merged branch to keep things tidy:
   ```bash
   git branch -d fix/<short-name>
   ```

Once `main` is pushed, installed clients auto-update to the new `@version` on their next check.

### Versioning convention

- **Patch** (`1.1` → `1.1.1`): selector fix, bug fix, no behavior change.
- **Minor** (`1.1` → `1.2`): new capability (a button, a new message type handled).
- **Major** (`1.x` → `2.0`): output format or interface change that could surprise an existing user.

## Notes

- Escape hatches for the branch guards (use sparingly): `git commit --no-verify`, or per-repo opt-out via `git config hooks.protectedBranches ""`.
- The guards live in `~/.config/git/hooks/` (`protected-branch-guard`, `push-protected-branch-guard`).
