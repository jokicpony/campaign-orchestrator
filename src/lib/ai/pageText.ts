/**
 * Turn a fetched HTML page into compact text for the copywriter: title, meta
 * description, product data from JSON-LD (Shopify and most stores emit it),
 * then the visible body text. No runtime imports — tested offline.
 */

const ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', trade: '™', reg: '®', copy: '©', times: '×',
};

export function decodeEntities(s: string): string {
    return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code: string) => {
        if (code[0] === '#') {
            const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
            return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
        }
        return ENTITIES[code.toLowerCase()] ?? m;
    });
}

function clean(s: string): string {
    return decodeEntities(s).replace(/[ \t\f\v\r]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{2,}/g, '\n').trim();
}

function metaContent(html: string, name: string): string {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, 'i');
    const tag = html.match(re)?.[0];
    const m = tag?.match(/content=(?:"([^"]*)"|'([^']*)')/i);
    const content = m?.[1] ?? m?.[2];
    return content ? clean(content) : '';
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

function offerPrices(offers: JsonValue | undefined): { price: number; currency: string }[] {
    const list = Array.isArray(offers) ? offers : offers ? [offers] : [];
    const out: { price: number; currency: string }[] = [];
    for (const offer of list) {
        if (!offer || typeof offer !== 'object' || Array.isArray(offer)) continue;
        const raw = offer.price ?? offer.lowPrice;
        if (raw === '' || raw === null || raw === undefined) continue;
        const price = Number(raw);
        if (!Number.isFinite(price) || price <= 0) continue;
        const currency = typeof offer.priceCurrency === 'string' ? offer.priceCurrency : '';
        out.push({ price, currency });
        if (offer.highPrice !== undefined && offer.highPrice !== '' && offer.highPrice !== null) {
            const high = Number(offer.highPrice);
            if (Number.isFinite(high) && high > 0) out.push({ price: high, currency });
        }
    }
    return out;
}

/**
 * Extract the inner text of the first matching <tag ...>...</tag> block in linear time.
 */
function extractTagInner(html: string, lower: string, tag: string, lastClose = false): string | undefined {
    const openNeedle = `<${tag}`;
    let pos = 0;
    while (pos < lower.length) {
        const start = lower.indexOf(openNeedle, pos);
        if (start === -1) return undefined;
        const nextChar = lower[start + openNeedle.length];
        if (nextChar !== '>' && nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\n' && nextChar !== '\r' && nextChar !== '/') {
            pos = start + openNeedle.length;
            continue;
        }
        const openEnd = lower.indexOf('>', start + openNeedle.length);
        if (openEnd === -1) return undefined;
        const closeNeedle = `</${tag}>`;
        const closeIdx = lastClose
            ? lower.lastIndexOf(closeNeedle)
            : lower.indexOf(closeNeedle, openEnd + 1);
        if (closeIdx === -1 || closeIdx <= openEnd) return undefined;
        return html.slice(openEnd + 1, closeIdx);
    }
    return undefined;
}

/**
 * Extract JSON-LD <script type="application/ld+json"> bodies in linear O(N) time
 * without regex backtracking on malformed/unclosed script tags.
 */
function extractJsonLdScripts(html: string, lower: string): string[] {
    const bodies: string[] = [];
    let pos = 0;
    while (pos < lower.length) {
        const start = lower.indexOf('<script', pos);
        if (start === -1) break;
        const nextChar = lower[start + 7];
        if (nextChar !== '>' && nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\n' && nextChar !== '\r') {
            pos = start + 7;
            continue;
        }
        const openEnd = lower.indexOf('>', start + 7);
        if (openEnd === -1) break;
        const closeIdx = lower.indexOf('</script>', openEnd + 1);
        if (closeIdx === -1) break;
        const openTag = lower.slice(start, openEnd + 1);
        if (openTag.includes('application/ld+json')) {
            bodies.push(html.slice(openEnd + 1, closeIdx));
        }
        pos = closeIdx + 9;
    }
    return bodies;
}

const STRIP_ALWAYS_TAGS = new Set([
    'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'head',
    'nav', 'footer', 'header', 'aside', 'dialog', 'cart-drawer',
]);
const CHROME_FORM_ACTION_RE = /action=["'][^"']*\/(cart|search|localization|contact|account)/i;

/**
 * Single-pass linear O(N) stripper for HTML comments and non-content tag blocks.
 * Immune to ReDoS on large or unclosed tags.
 */
function stripNonContentBlocks(html: string): string {
    const lower = html.toLowerCase();
    const out: string[] = [];
    // If a closing </tag> doesn't exist anywhere ahead, remember it so repeated
    // unclosed <tag> tokens never rescan to EOF (prevents O(N^2) on malformed HTML).
    const missingCloseTag = new Set<string>();
    let cursor = 0;
    let i = 0;
    const len = html.length;

    while (i < len) {
        const lt = lower.indexOf('<', i);
        if (lt === -1) break;

        // HTML comments <!-- ... -->
        if (lower.startsWith('<!--', lt)) {
            const endComment = lower.indexOf('-->', lt + 4);
            out.push(html.slice(cursor, lt), ' ');
            if (endComment === -1) {
                cursor = len;
                break;
            }
            cursor = endComment + 3;
            i = cursor;
            continue;
        }

        // Parse ASCII tag name after '<'
        let nameEnd = lt + 1;
        while (nameEnd < len) {
            const ch = lower.charCodeAt(nameEnd);
            const isTagChar = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 45; // a-z, 0-9, '-'
            if (!isTagChar) break;
            nameEnd++;
        }
        const tagName = lower.slice(lt + 1, nameEnd);
        const boundary = lower[nameEnd];
        const validBoundary = boundary === '>' || boundary === ' ' || boundary === '\t' || boundary === '\n' || boundary === '\r' || boundary === '/';

        if (validBoundary && (STRIP_ALWAYS_TAGS.has(tagName) || tagName === 'form')) {
            const openEnd = lower.indexOf('>', nameEnd);
            if (openEnd === -1) break;
            const shouldStrip = tagName !== 'form' || CHROME_FORM_ACTION_RE.test(lower.slice(lt, openEnd + 1));
            if (shouldStrip) {
                const closeNeedle = `</${tagName}>`;
                let closeIdx = -1;
                if (!missingCloseTag.has(tagName)) {
                    closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
                    if (closeIdx === -1) missingCloseTag.add(tagName);
                }
                out.push(html.slice(cursor, lt), ' ');
                // If the closing tag is missing, skip only the opening tag so malformed HTML stays O(N)
                cursor = closeIdx !== -1 ? closeIdx + closeNeedle.length : openEnd + 1;
                i = cursor;
                continue;
            }
            i = openEnd + 1;
            continue;
        }

        i = lt + 1;
    }

    if (cursor < len) out.push(html.slice(cursor));
    return out.join('');
}

/**
 * Product facts from JSON-LD: name, description, price, options, rating.
 * Shopify emits a ProductGroup whose variants carry the offers.
 */
function productFacts(html: string, lower: string): string[] {
    const facts: string[] = [];
    const scripts = extractJsonLdScripts(html, lower);
    const visit = (node: JsonValue) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(visit); return; }
        const types = ([] as JsonValue[]).concat(node['@type'] ?? []);
        if (types.includes('Product') || types.includes('ProductGroup')) {
            const name = typeof node.name === 'string' ? clean(node.name) : '';
            if (name) facts.push(`Product: ${name}`);
            if (typeof node.description === 'string') facts.push(`Description: ${clean(node.description.replace(/<[^>]+>/g, ' '))}`);
            const variants = (Array.isArray(node.hasVariant) ? node.hasVariant : []).filter(
                (v): v is { [k: string]: JsonValue } => !!v && typeof v === 'object' && !Array.isArray(v));
            const prices = [...offerPrices(node.offers), ...variants.flatMap(v => offerPrices(v.offers))];
            if (prices.length > 0) {
                const low = Math.min(...prices.map(p => p.price));
                const high = Math.max(...prices.map(p => p.price));
                const money = (n: number) => n.toFixed(2);
                facts.push(`Price: ${low === high ? money(low) : `${money(low)}–${money(high)}`} ${prices[0].currency}`.trim());
            }
            // Variant names usually repeat the product name: "Case - Tote" → "Tote".
            const options = variants
                .map(v => (typeof v.name === 'string' ? clean(v.name) : ''))
                .map(v => (name && v.startsWith(name) ? v.slice(name.length).replace(/^[\s\-–—/|:]+/, '') : v))
                .filter(Boolean);
            if (options.length > 1) facts.push(`Options: ${[...new Set(options)].join(', ')}`);
            const rating = node.aggregateRating;
            if (rating && typeof rating === 'object' && !Array.isArray(rating) && rating.ratingValue !== undefined) {
                facts.push(`Rating: ${rating.ratingValue}${rating.reviewCount !== undefined ? ` from ${rating.reviewCount} reviews` : ''}`);
            }
        }
        if (node['@graph']) visit(node['@graph']);
    };
    for (const body of scripts) {
        try { visit(JSON.parse(body) as JsonValue); } catch { /* malformed JSON-LD is common */ }
    }
    return [...new Set(facts)];
}

// Store chrome that survives tag stripping: menus, carts, carousels, buttons.
const UI_LINE = /^(skip to (main )?content|menu|search|close|clear|zoom|previous|next|login|log in|sign in|account|cart|\d+ items?|your cart is empty|continue shopping|add to cart.*|buy it now|quantity:?|share|×|go to (item|slide) \d+|slide \d+( of \d+)?|(read|view|show|learn) more|click hotspots.*|@[\w.]+)$/i;

export function htmlToPageText(html: string, limit: number): { title: string; text: string } {
    const lower = html.toLowerCase();
    const title = clean(extractTagInner(html, lower, 'title') ?? '') || metaContent(html, 'og:title');
    const description = metaContent(html, 'description') || metaContent(html, 'og:description');
    const facts = productFacts(html, lower);
    const factText = facts.join('\n');

    // Prefer <main> when it has content: it leaves out the store's header, menus and cart drawer.
    const main = extractTagInner(html, lower, 'main', true);
    const rootHtml = (main?.trim() ? main : undefined) ?? extractTagInner(html, lower, 'body', true) ?? html;
    const body = stripNonContentBlocks(rootHtml)
        .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');

    const seenLines = new Set<string>();
    const keptLines: string[] = [];
    let keptLength = 0;
    const stopLength = limit + 500;
    for (const rawLine of clean(body).split('\n')) {
        const line = rawLine.trim();
        if (line.length <= 1 || UI_LINE.test(line)) continue;
        if (seenLines.has(line)) continue;
        if (line.length > 40 && factText.includes(line)) continue;
        seenLines.add(line);
        keptLines.push(line);
        keptLength += line.length + 1;
        if (keptLength >= stopLength) break;
    }
    const visible = keptLines.join('\n');

    const text = [description && `Summary: ${description}`, ...facts, visible].filter(Boolean).join('\n');
    // Cut at a line break so the last line isn't half a sentence.
    if (text.length <= limit) return { title, text };
    const cut = text.lastIndexOf('\n', limit);
    return { title, text: text.slice(0, cut > limit / 2 ? cut : limit) };
}
