const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '\u2013',
    mdash: '\u2014',
    hellip: '\u2026',
    copy: '\u00a9',
    reg: '\u00ae',
    trade: '\u2122',
    laquo: '\u00ab',
    raquo: '\u00bb',
    times: '\u00d7',
    divide: '\u00f7',
    minus: '\u2212',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
    bull: '\u2022',
    middot: '\u00b7',
    sect: '\u00a7',
    para: '\u00b6',
};
const VOID_TAGS = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'title', 'textarea']);
const NOISE_TAGS = new Set([
    'script',
    'style',
    'noscript',
    'template',
    'iframe',
    'object',
    'embed',
    'svg',
    'nav',
    'header',
    'footer',
    'aside',
]);
const NOISE_IDS = new Set(['docversions', 'pgsidewrap', 'docnav']);
const NOISE_CLASSES = new Set([
    'navheader',
    'navfooter',
    'doc-versions',
    'sidebar',
    'breadcrumb',
    'breadcrumbs',
    'toc',
    'page-toc',
    'site-header',
    'site-footer',
]);
const CONTAINER_SELECTORS = {
    postgres: ['#docContent', 'main', 'article', 'body'],
    oracle: ['article', '#content', '.body', 'main', 'body'],
    mysql: ['#docs-body', '.section', '.chapter', 'main', 'body'],
    mariadb: ['article', 'main', '.content', 'body'],
    vastbase: ['article', 'main', '.content', 'body'],
};
const BLOCK_TAGS = new Set([
    'address',
    'article',
    'aside',
    'blockquote',
    'dd',
    'details',
    'dialog',
    'div',
    'dl',
    'dt',
    'fieldset',
    'figcaption',
    'figure',
    'footer',
    'form',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'hr',
    'li',
    'main',
    'nav',
    'ol',
    'p',
    'pre',
    'section',
    'table',
    'ul',
]);
export function decodeHtmlEntities(input) {
    if (!input.includes('&'))
        return input;
    return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const cp = Number.parseInt(entity.slice(2), 16);
            if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
                try {
                    return String.fromCodePoint(cp);
                }
                catch {
                    return match;
                }
            }
            return match;
        }
        if (entity.startsWith('#')) {
            const cp = Number.parseInt(entity.slice(1), 10);
            if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
                try {
                    return String.fromCodePoint(cp);
                }
                catch {
                    return match;
                }
            }
            return match;
        }
        const named = NAMED_ENTITIES[entity.toLowerCase()];
        return named !== undefined ? named : match;
    });
}
function isWhitespaceChar(code) {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}
function isTagNameChar(code) {
    return ((code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 45 ||
        code === 95 ||
        code === 58);
}
function parseAttributes(input, startIdx) {
    const attrs = {};
    let i = startIdx;
    const len = input.length;
    let selfClosing = false;
    while (i < len) {
        while (i < len && isWhitespaceChar(input.charCodeAt(i)))
            i += 1;
        if (i >= len)
            break;
        const ch = input[i];
        if (ch === '>') {
            i += 1;
            break;
        }
        if (ch === '/' && input[i + 1] === '>') {
            selfClosing = true;
            i += 2;
            break;
        }
        if (ch === '/') {
            i += 1;
            continue;
        }
        const nameStart = i;
        while (i < len) {
            const c = input.charCodeAt(i);
            if (isWhitespaceChar(c) || c === 61 || c === 62 || c === 47)
                break;
            i += 1;
        }
        const name = input.slice(nameStart, i).toLowerCase();
        if (!name) {
            i += 1;
            continue;
        }
        while (i < len && isWhitespaceChar(input.charCodeAt(i)))
            i += 1;
        let value = '';
        if (i < len && input[i] === '=') {
            i += 1;
            while (i < len && isWhitespaceChar(input.charCodeAt(i)))
                i += 1;
            if (i < len) {
                const quote = input[i];
                if (quote === '"' || quote === "'") {
                    i += 1;
                    const valStart = i;
                    const closePos = input.indexOf(quote, i);
                    if (closePos === -1) {
                        value = input.slice(valStart);
                        i = len;
                    }
                    else {
                        value = input.slice(valStart, closePos);
                        i = closePos + 1;
                    }
                }
                else {
                    const valStart = i;
                    while (i < len) {
                        const c = input.charCodeAt(i);
                        if (isWhitespaceChar(c) || c === 62)
                            break;
                        i += 1;
                    }
                    value = input.slice(valStart, i);
                }
            }
        }
        attrs[name] = decodeHtmlEntities(value);
    }
    return { attrs, nextIdx: i, selfClosing };
}
export function parseHtml(html) {
    const root = { kind: 'element', tag: '#document', attrs: {}, children: [] };
    const stack = [root];
    const len = html.length;
    let i = 0;
    const pushText = (raw) => {
        if (!raw)
            return;
        const parent = stack[stack.length - 1];
        parent.children.push({ kind: 'text', value: decodeHtmlEntities(raw) });
    };
    while (i < len) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
            pushText(html.slice(i));
            break;
        }
        if (lt > i) {
            pushText(html.slice(i, lt));
        }
        // Comment
        if (html.startsWith('<!--', lt)) {
            const end = html.indexOf('-->', lt + 4);
            i = end === -1 ? len : end + 3;
            continue;
        }
        // Declaration or processing instruction
        if (html[lt + 1] === '!' || html[lt + 1] === '?') {
            const end = html.indexOf('>', lt + 2);
            i = end === -1 ? len : end + 1;
            continue;
        }
        // Closing tag
        if (html[lt + 1] === '/') {
            let j = lt + 2;
            while (j < len && isWhitespaceChar(html.charCodeAt(j)))
                j += 1;
            const nameStart = j;
            while (j < len && isTagNameChar(html.charCodeAt(j)))
                j += 1;
            const tag = html.slice(nameStart, j).toLowerCase();
            const gt = html.indexOf('>', j);
            i = gt === -1 ? len : gt + 1;
            if (tag) {
                // Pop back to matching open tag if present on stack (keep #document)
                for (let k = stack.length - 1; k >= 1; k -= 1) {
                    if (stack[k].tag === tag) {
                        stack.length = k;
                        break;
                    }
                }
            }
            continue;
        }
        // Opening tag
        let j = lt + 1;
        if (j >= len || !isTagNameChar(html.charCodeAt(j))) {
            pushText('<');
            i = lt + 1;
            continue;
        }
        const nameStart = j;
        while (j < len && isTagNameChar(html.charCodeAt(j)))
            j += 1;
        const tag = html.slice(nameStart, j).toLowerCase();
        const { attrs, nextIdx, selfClosing } = parseAttributes(html, j);
        i = nextIdx;
        const node = { kind: 'element', tag, attrs, children: [] };
        stack[stack.length - 1].children.push(node);
        if (VOID_TAGS.has(tag) || selfClosing) {
            continue;
        }
        if (RAW_TEXT_TAGS.has(tag)) {
            const closeRe = new RegExp(`</\\s*${tag}\\s*>`, 'i');
            const rest = html.slice(i);
            const m = closeRe.exec(rest);
            if (m) {
                if (m.index > 0) {
                    node.children.push({ kind: 'text', value: rest.slice(0, m.index) });
                }
                i += m.index + m[0].length;
            }
            else {
                if (rest)
                    node.children.push({ kind: 'text', value: rest });
                i = len;
            }
            continue;
        }
        stack.push(node);
    }
    return root;
}
function getClasses(node) {
    const cls = node.attrs.class;
    if (!cls)
        return [];
    return cls
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}
function isNoiseNode(node) {
    if (NOISE_TAGS.has(node.tag))
        return true;
    if (Object.hasOwn(node.attrs, 'hidden'))
        return true;
    if ((node.attrs['aria-hidden'] ?? '').toLowerCase() === 'true')
        return true;
    const id = (node.attrs.id ?? '').toLowerCase();
    if (id && NOISE_IDS.has(id))
        return true;
    const classes = getClasses(node);
    for (const c of classes) {
        if (NOISE_CLASSES.has(c))
            return true;
    }
    const style = (node.attrs.style ?? '').toLowerCase();
    if (/display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/.test(style)) {
        return true;
    }
    return false;
}
function stripNoise(node) {
    const kept = [];
    for (const child of node.children) {
        if (child.kind === 'element') {
            if (isNoiseNode(child))
                continue;
            stripNoise(child);
        }
        kept.push(child);
    }
    node.children = kept;
}
function matchesSelector(node, selector) {
    if (selector.startsWith('#')) {
        return (node.attrs.id ?? '').toLowerCase() === selector.slice(1).toLowerCase();
    }
    if (selector.startsWith('.')) {
        const target = selector.slice(1).toLowerCase();
        return getClasses(node).includes(target);
    }
    return node.tag === selector.toLowerCase();
}
function findFirstMatch(node, selector) {
    for (const child of node.children) {
        if (child.kind !== 'element')
            continue;
        if (matchesSelector(child, selector))
            return child;
        const nested = findFirstMatch(child, selector);
        if (nested)
            return nested;
    }
    return undefined;
}
function getRawText(node) {
    if (node.kind === 'text')
        return node.value;
    return node.children.map(getRawText).join('');
}
function getNormalizedText(node) {
    return getRawText(node).replace(/\s+/g, ' ').trim();
}
function renderInlineChildren(node, listDepth) {
    return node.children.map((c) => renderNode(c, listDepth, true)).join('');
}
function renderChildren(node, listDepth, inline) {
    if (inline) {
        return renderInlineChildren(node, listDepth);
    }
    const parts = [];
    for (const child of node.children) {
        parts.push(renderNode(child, listDepth, false));
    }
    return parts.join('');
}
function renderTable(table) {
    const rows = [];
    const collectRows = (n) => {
        for (const child of n.children) {
            if (child.kind !== 'element')
                continue;
            if (child.tag === 'tr') {
                rows.push(child);
            }
            else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
                collectRows(child);
            }
        }
    };
    collectRows(table);
    if (rows.length === 0)
        return '';
    const matrix = [];
    let maxCols = 0;
    for (const row of rows) {
        const cells = [];
        for (const child of row.children) {
            if (child.kind !== 'element')
                continue;
            if (child.tag === 'th' || child.tag === 'td') {
                const text = renderInlineChildren(child, 0)
                    .replace(/\r?\n+/g, '<br>')
                    .replace(/\s+/g, ' ')
                    .replace(/\|/g, '\\|')
                    .trim();
                cells.push(text);
            }
        }
        if (cells.length > 0) {
            if (cells.length > maxCols)
                maxCols = cells.length;
            matrix.push(cells);
        }
    }
    if (matrix.length === 0 || maxCols === 0)
        return '';
    const normalizeRow = (cells) => {
        const padded = [...cells];
        while (padded.length < maxCols)
            padded.push('');
        return `| ${padded.join(' | ')} |`;
    };
    const lines = [];
    lines.push(normalizeRow(matrix[0]));
    lines.push(`| ${Array(maxCols).fill('---').join(' | ')} |`);
    for (let r = 1; r < matrix.length; r += 1) {
        lines.push(normalizeRow(matrix[r]));
    }
    return `\n\n${lines.join('\n')}\n\n`;
}
function renderList(list, ordered, depth) {
    const indent = '  '.repeat(depth);
    const items = [];
    let index = 1;
    for (const child of list.children) {
        if (child.kind !== 'element' || child.tag !== 'li')
            continue;
        const prefix = ordered ? `${index}. ` : '- ';
        index += 1;
        const inlineParts = [];
        const nestedLists = [];
        for (const liChild of child.children) {
            if (liChild.kind === 'element' && (liChild.tag === 'ul' || liChild.tag === 'ol')) {
                nestedLists.push(renderList(liChild, liChild.tag === 'ol', depth + 1).trimEnd());
            }
            else {
                inlineParts.push(renderNode(liChild, depth + 1, true));
            }
        }
        const content = inlineParts
            .join('')
            .replace(/[ \t]*\n[ \t]*/g, '\n')
            .replace(/\s+/g, ' ')
            .trim();
        let line = `${indent}${prefix}${content}`;
        if (nestedLists.length > 0) {
            line += `\n${nestedLists.map((s) => s.replace(/^\n+/, '')).join('\n')}`;
        }
        items.push(line);
    }
    if (items.length === 0)
        return '';
    return depth === 0 ? `\n\n${items.join('\n')}\n\n` : `\n${items.join('\n')}`;
}
function renderNode(node, listDepth, inInline) {
    if (node.kind === 'text') {
        // Preserve spaces across inline tags while collapsing newlines/tabs in normal HTML flow.
        return node.value.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ');
    }
    const tag = node.tag;
    if (isNoiseNode(node))
        return '';
    // Headings
    if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const text = renderInlineChildren(node, listDepth).replace(/\s+/g, ' ').trim();
        return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }
    // Preformatted / fenced code block
    if (tag === 'pre') {
        let lang = '';
        const codeChild = node.children.find((c) => c.kind === 'element' && c.tag === 'code');
        if (codeChild?.attrs.class) {
            const m = codeChild.attrs.class.match(/(?:language|lang)-([a-z0-9_+-]+)/i);
            if (m?.[1])
                lang = m[1].toLowerCase();
        }
        const raw = getRawText(codeChild ?? node).replace(/^\n+|\n+$/g, '');
        const fence = raw.includes('```') ? '````' : '```';
        return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
    }
    // Inline code
    if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt') {
        const text = getRawText(node).replace(/\s+/g, ' ').trim();
        if (!text)
            return '';
        return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
    }
    // Emphasis / Strong
    if (tag === 'strong' || tag === 'b') {
        const text = renderInlineChildren(node, listDepth).trim();
        return text ? `**${text}**` : '';
    }
    if (tag === 'em' || tag === 'i') {
        const text = renderInlineChildren(node, listDepth).trim();
        return text ? `*${text}*` : '';
    }
    // Links
    if (tag === 'a') {
        const text = renderInlineChildren(node, listDepth).replace(/\s+/g, ' ').trim();
        const href = (node.attrs.href ?? '').trim();
        if (!text)
            return '';
        if (!href ||
            href.startsWith('#') ||
            href.toLowerCase().startsWith('javascript:') ||
            href.toLowerCase().startsWith('mailto:')) {
            return text;
        }
        return `[${text}](${href})`;
    }
    if (tag === 'br')
        return inInline ? '\n' : '\n';
    if (tag === 'hr')
        return '\n\n---\n\n';
    if (tag === 'img') {
        const alt = (node.attrs.alt ?? '').trim();
        return alt ? `[${alt}]` : '';
    }
    if (tag === 'ul')
        return renderList(node, false, listDepth);
    if (tag === 'ol')
        return renderList(node, true, listDepth);
    if (tag === 'table')
        return renderTable(node);
    if (tag === 'blockquote') {
        const inner = renderChildren(node, listDepth, false).trim();
        if (!inner)
            return '';
        const quoted = inner
            .split('\n')
            .map((line) => (line.trim() ? `> ${line}` : '>'))
            .join('\n');
        return `\n\n${quoted}\n\n`;
    }
    if (tag === 'dt') {
        const text = renderInlineChildren(node, listDepth).replace(/\s+/g, ' ').trim();
        return text ? `\n\n**${text}**\n` : '';
    }
    if (tag === 'dd') {
        const inner = renderChildren(node, listDepth, false).trim();
        return inner ? `${inner}\n\n` : '';
    }
    const inner = renderChildren(node, listDepth, inInline);
    if (BLOCK_TAGS.has(tag)) {
        const trimmed = inner.trim();
        return trimmed ? `\n\n${trimmed}\n\n` : '';
    }
    return inner;
}
function cleanupMarkdown(raw) {
    return raw
        .replace(/\r\n/g, '\n')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+(?=[#*>])/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\n\n[ \t]+/g, '\n\n')
        .trim();
}
export function renderHtmlToMarkdown(html, engine) {
    const doc = parseHtml(html);
    stripNoise(doc);
    let container;
    const selectors = CONTAINER_SELECTORS[engine];
    for (const selector of selectors) {
        const hit = findFirstMatch(doc, selector);
        if (hit) {
            container = hit;
            break;
        }
    }
    const target = container ?? doc;
    const rendered = renderChildren(target, 0, false);
    return cleanupMarkdown(rendered);
}
export function extractHtmlLinks(html) {
    const doc = parseHtml(html);
    const links = [];
    const walk = (node) => {
        for (const child of node.children) {
            if (child.kind !== 'element')
                continue;
            if (child.tag === 'script' || child.tag === 'style' || child.tag === 'noscript')
                continue;
            if (child.tag === 'a') {
                const href = (child.attrs.href ?? '').trim();
                const title = getNormalizedText(child);
                if (href && title) {
                    links.push({ href, title });
                }
                continue;
            }
            walk(child);
        }
    };
    walk(doc);
    return links;
}
function resolveVastdataHref(raw) {
    if (typeof raw !== 'string')
        return '';
    const trimmed = raw.trim();
    if (!trimmed)
        return '';
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://'))
        return trimmed;
    if (trimmed.startsWith('/'))
        return `https://docs.vastdata.com.cn${trimmed}`;
    return trimmed;
}
function applyVastdataMarks(text, marks) {
    if (!text || !marks || marks.length === 0)
        return text;
    let result = text;
    for (const mark of marks) {
        switch (mark.type) {
            case 'code':
                result = result.includes('`') ? `\`\` ${result} \`\`` : `\`${result}\``;
                break;
            case 'bold':
            case 'strong':
                if (result.trim())
                    result = `**${result.trim()}**`;
                break;
            case 'italic':
            case 'em':
                if (result.trim())
                    result = `*${result.trim()}*`;
                break;
            case 'link': {
                const href = resolveVastdataHref(mark.attrs?.href);
                if (href && result.trim()) {
                    result = `[${result.trim()}](${href})`;
                }
                break;
            }
            default:
                break;
        }
    }
    return result;
}
function renderVastdataRawText(node) {
    if (node.type === 'text')
        return typeof node.text === 'string' ? node.text : '';
    if (node.type === 'hardBreak')
        return '\n';
    if (!Array.isArray(node.content))
        return '';
    return node.content.map(renderVastdataRawText).join('');
}
function renderVastdataInline(nodes) {
    if (!Array.isArray(nodes))
        return '';
    return nodes.map((child) => renderVastdataNode(child, 0, true)).join('');
}
function renderVastdataTable(node) {
    const rows = [];
    if (Array.isArray(node.content)) {
        for (const child of node.content) {
            if (child.type === 'tableRow')
                rows.push(child);
        }
    }
    if (rows.length === 0)
        return '';
    const matrix = [];
    let maxCols = 0;
    for (const row of rows) {
        const cells = [];
        for (const cell of row.content ?? []) {
            if (cell.type !== 'tableHeader' && cell.type !== 'tableCell')
                continue;
            const cellText = (cell.content ?? [])
                .map((c) => renderVastdataNode(c, 0, false).trim())
                .filter(Boolean)
                .join('<br>')
                .replace(/\r?\n+/g, '<br>')
                .replace(/\s+/g, ' ')
                .replace(/\|/g, '\\|')
                .trim();
            cells.push(cellText);
        }
        if (cells.length > 0) {
            if (cells.length > maxCols)
                maxCols = cells.length;
            matrix.push(cells);
        }
    }
    if (matrix.length === 0 || maxCols === 0)
        return '';
    const normalizeRow = (cells) => {
        const padded = [...cells];
        while (padded.length < maxCols)
            padded.push('');
        return `| ${padded.join(' | ')} |`;
    };
    const lines = [
        normalizeRow(matrix[0]),
        `| ${Array(maxCols).fill('---').join(' | ')} |`,
    ];
    for (let r = 1; r < matrix.length; r += 1) {
        lines.push(normalizeRow(matrix[r]));
    }
    return `\n\n${lines.join('\n')}\n\n`;
}
function renderVastdataList(node, ordered, depth) {
    const indent = '  '.repeat(depth);
    const items = [];
    let idx = 1;
    for (const child of node.content ?? []) {
        if (child.type !== 'listItem')
            continue;
        const prefix = ordered ? `${idx}. ` : '- ';
        idx += 1;
        const textParts = [];
        const subParts = [];
        for (const liChild of child.content ?? []) {
            if (liChild.type === 'bulletList' || liChild.type === 'orderedList') {
                subParts.push(renderVastdataList(liChild, liChild.type === 'orderedList', depth + 1).replace(/^\n+|\n+$/g, ''));
            }
            else {
                const rendered = renderVastdataNode(liChild, depth + 1, false).trim();
                if (rendered)
                    textParts.push(rendered);
            }
        }
        let line = `${indent}${prefix}${textParts.join('\n').trim()}`;
        if (subParts.length > 0) {
            line += `\n${subParts.join('\n')}`;
        }
        items.push(line);
    }
    if (items.length === 0)
        return '';
    return depth === 0 ? `\n\n${items.join('\n')}\n\n` : `\n${items.join('\n')}`;
}
function renderVastdataNode(node, listDepth, inInline) {
    if (!node || typeof node !== 'object')
        return '';
    const type = node.type ?? '';
    if (type === 'text') {
        const raw = typeof node.text === 'string' ? node.text : '';
        return applyVastdataMarks(raw, node.marks);
    }
    if (type === 'hardBreak')
        return '\n';
    if (type === 'horizontalRule')
        return '\n\n---\n\n';
    if (type === 'image' || type === 'imageBlock') {
        const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
        return alt ? `[${alt}]` : '';
    }
    if (type === 'linkcard') {
        const title = typeof node.attrs?.title === 'string' ? node.attrs.title.trim() : '';
        const href = resolveVastdataHref(node.attrs?.href);
        if (!title)
            return '';
        return href ? `[${title}](${href})` : title;
    }
    if (type === 'heading') {
        const rawLevel = typeof node.attrs?.level === 'number' ? node.attrs.level : 2;
        const level = Math.min(6, Math.max(1, Math.floor(rawLevel)));
        const text = renderVastdataInline(node.content).replace(/\s+/g, ' ').trim();
        return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }
    if (type === 'codeBlock') {
        const lang = typeof node.attrs?.language === 'string'
            ? node.attrs.language.trim()
            : typeof node.attrs?.lang === 'string'
                ? node.attrs.lang.trim()
                : '';
        const code = renderVastdataRawText(node).replace(/^\n+|\n+$/g, '');
        const fence = code.includes('```') ? '````' : '```';
        return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
    }
    if (type === 'bulletList')
        return renderVastdataList(node, false, listDepth);
    if (type === 'orderedList')
        return renderVastdataList(node, true, listDepth);
    if (type === 'table')
        return renderVastdataTable(node);
    if (type === 'blockquote') {
        const inner = (node.content ?? [])
            .map((c) => renderVastdataNode(c, listDepth, false))
            .join('')
            .trim();
        if (!inner)
            return '';
        const quoted = inner
            .split('\n')
            .map((line) => (line.trim() ? `> ${line}` : '>'))
            .join('\n');
        return `\n\n${quoted}\n\n`;
    }
    if (type === 'paragraph') {
        const inner = renderVastdataInline(node.content).trim();
        if (!inner)
            return '';
        return inInline ? inner : `\n\n${inner}\n\n`;
    }
    if (Array.isArray(node.content)) {
        return node.content.map((c) => renderVastdataNode(c, listDepth, inInline)).join('');
    }
    return '';
}
export function renderVastdataDocJson(jsonText) {
    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    }
    catch {
        return '';
    }
    const title = typeof parsed.data?.title === 'string' ? parsed.data.title.trim() : '';
    const content = parsed.data?.content;
    let body = '';
    if (content && typeof content === 'object') {
        body = cleanupMarkdown(renderVastdataNode(content, 0, false));
    }
    else if (typeof content === 'string') {
        body = cleanupMarkdown(content);
    }
    if (title && !body.startsWith('#')) {
        return cleanupMarkdown(`# ${title}\n\n${body}`);
    }
    return body || (title ? `# ${title}` : '');
}
//# sourceMappingURL=html.js.map