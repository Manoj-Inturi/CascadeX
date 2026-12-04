/* ==========================================================================
   CascadeX analyzer
   --------------------------------------------------------------------------
   1. Text helpers        – comment stripping, string/escape aware scanning
   2. Selector engine     – specificity + structured selector parsing and
                            "can these two selectors hit the same element?"
   3. Stylesheet parser   – rules, nesting (&), @media/@supports/@container,
                            @layer ordering, @property, @keyframes
   4. Cascade engine      – real cascade priority (importance, layer,
                            specificity, order) used to find declarations
                            that silently lose
   5. Lint checks         – duplicates, shorthand overrides, variables,
                            keyframes, !important, fragile selectors, typos
   ========================================================================== */

/* ==========================================================================
   1. TEXT HELPERS
   ========================================================================== */

// Skip a quoted string starting at text[index]. Returns the closing quote
// index. A string that hits a raw newline is a "bad string" in CSS, so it
// ends before the newline instead of swallowing the rest of the file.
function skipString(text, index) {
    const quote = text[index];

    for (let i = index + 1; i < text.length; i++) {
        const character = text[i];

        if (character === "\\") {
            i++;
            continue;
        }

        if (character === quote) return i;
        if (character === "\n") return i - 1;
    }

    return text.length - 1;
}

// Remove comments but keep every character position (comments become spaces,
// newlines stay). This keeps offsets and line numbers accurate.
function stripComments(css) {
    let result = "";
    let unterminated = false;

    for (let i = 0; i < css.length; i++) {
        const character = css[i];

        if (character === "\\") {
            result += character;

            if (i + 1 < css.length) {
                result += css[i + 1];
                i++;
            }

            continue;
        }

        if (character === "'" || character === '"') {
            const end = skipString(css, i);
            result += css.slice(i, end + 1);
            i = end;
            continue;
        }

        if (character === "/" && css[i + 1] === "*") {
            const end = css.indexOf("*/", i + 2);
            const stop = end === -1 ? css.length : end + 2;

            if (end === -1) unterminated = true;

            for (let j = i; j < stop; j++) {
                result += css[j] === "\n" ? "\n" : " ";
            }

            i = stop - 1;
            continue;
        }

        result += character;
    }

    return { text: result, unterminated };
}

// Kept for API compatibility
function removeComments(css) {
    return stripComments(String(css ?? "")).text;
}

// Build a function that converts a character offset to a 1-based line number
function createLineLookup(text) {
    const starts = [0];

    for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") starts.push(i + 1);
    }

    return offset => {
        let low = 0;
        let high = starts.length - 1;

        while (low < high) {
            const middle = Math.ceil((low + high) / 2);

            if (starts[middle] <= offset) low = middle;
            else high = middle - 1;
        }

        return low + 1;
    };
}

// First index (>= from) of one of `targets` outside strings, () and [].
// "{" and "}" always count, so one missing ")" can't swallow the whole file.
function findTopLevel(text, from, targets) {
    let round = 0;
    let square = 0;

    for (let i = from; i < text.length; i++) {
        const character = text[i];

        if (character === "\\") {
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            i = skipString(text, i);
            continue;
        }

        if ((character === "{" || character === "}") && targets.includes(character)) {
            return i;
        }

        if (character === "(") { round++; continue; }
        if (character === ")") { if (round > 0) round--; continue; }
        if (character === "[") { square++; continue; }
        if (character === "]") { if (square > 0) square--; continue; }

        if (round === 0 && square === 0 && targets.includes(character)) {
            return i;
        }
    }

    return -1;
}

// Index of the "}" matching the "{" at openingIndex, or -1
function findClosingBrace(text, openingIndex) {
    let depth = 1;

    for (let i = openingIndex + 1; i < text.length; i++) {
        const character = text[i];

        if (character === "\\") {
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            i = skipString(text, i);
            continue;
        }

        if (character === "{") depth++;
        if (character === "}") depth--;

        if (depth === 0) return i;
    }

    return -1;
}

// Index of the ")" matching the "(" at openingIndex, or -1
function findMatchingParenthesis(text, openingIndex) {
    let depth = 1;

    for (let i = openingIndex + 1; i < text.length; i++) {
        const character = text[i];

        if (character === "\\") {
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            i = skipString(text, i);
            continue;
        }

        if (character === "(") depth++;
        if (character === ")") depth--;

        if (depth === 0) return i;
    }

    return -1;
}

// Split on a delimiter that is not inside strings, (), [] or {}
function splitTopLevel(text, delimiter, keepEmpty = false) {
    const parts = [];
    let current = "";
    let round = 0;
    let square = 0;
    let curly = 0;

    for (let i = 0; i < text.length; i++) {
        const character = text[i];

        if (character === "\\") {
            current += character;

            if (i + 1 < text.length) {
                current += text[i + 1];
                i++;
            }

            continue;
        }

        if (character === '"' || character === "'") {
            const end = skipString(text, i);
            current += text.slice(i, end + 1);
            i = end;
            continue;
        }

        if (character === "(") round++;
        if (character === ")" && round > 0) round--;
        if (character === "[") square++;
        if (character === "]" && square > 0) square--;
        if (character === "{") curly++;
        if (character === "}" && curly > 0) curly--;

        if (
            character === delimiter &&
            round === 0 &&
            square === 0 &&
            curly === 0
        ) {
            parts.push(current.trim());
            current = "";
        } else {
            current += character;
        }
    }

    parts.push(current.trim());

    return keepEmpty ? parts : parts.filter(Boolean);
}

// Split a selector list on top-level commas
function splitSelectors(selector) {
    return splitTopLevel(selector, ",");
}

// Collapse whitespace and spacing around combinators so that
// ".a>.b" and ".a  >  .b" are recognised as the same selector.
function normalizeSelector(selector) {
    let result = "";
    let pendingSpace = false;

    for (let i = 0; i < selector.length; i++) {
        const character = selector[i];

        if (character === "\\") {
            result += character + (selector[i + 1] ?? "");
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            const end = skipString(selector, i);
            result += selector.slice(i, end + 1);
            i = end;
            continue;
        }

        if (/\s/.test(character)) {
            pendingSpace = true;
            continue;
        }

        if (character === ">" || character === "+" || character === "~") {
            result = result.replace(/ $/, "") + character;
            pendingSpace = false;
            continue;
        }

        if (pendingSpace && result && !/[>+~(,]$/.test(result)) result += " ";

        pendingSpace = false;
        result += character;
    }

    return result.trim();
}

// Read an identifier (handles \: escapes and non-ASCII characters)
function readIdentifierEnd(text, index) {
    let i = index;

    while (i < text.length) {
        const character = text[i];

        if (character === "\\") {
            i++;

            if (i < text.length && /[0-9a-fA-F]/.test(text[i])) {
                let digits = 0;

                while (i < text.length && digits < 6 && /[0-9a-fA-F]/.test(text[i])) {
                    i++;
                    digits++;
                }

                if (i < text.length && /\s/.test(text[i])) i++;
            } else {
                i++;
            }

            continue;
        }

        if (/[\w-]/.test(character) || character.charCodeAt(0) > 127) {
            i++;
            continue;
        }

        break;
    }

    return i;
}

function levenshtein(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;

    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
        const current = [i];

        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }

        previous = current;
    }

    return previous[b.length];
}

/* ==========================================================================
   2. SELECTOR ENGINE
   ========================================================================== */

function compareSpecificity(first, second) {
    for (let i = 0; i < 3; i++) {
        if (first[i] > second[i]) return 1;
        if (first[i] < second[i]) return -1;
    }

    return 0;
}

function formatSpecificity(specificity) {
    return specificity.join("-");
}

const LEGACY_PSEUDO_ELEMENTS = new Set([
    "before",
    "after",
    "first-line",
    "first-letter"
]);

const specificityCache = new Map();

// Selector specificity as [ids, classes, elements]
function calculateSelectorSpecificity(selector) {
    const cached = specificityCache.get(selector);

    if (cached) return [...cached];

    const result = computeSpecificity(selector);

    if (specificityCache.size > 20000) specificityCache.clear();
    specificityCache.set(selector, result);

    return [...result];
}

function computeSpecificity(selector) {
    let ids = 0;
    let classes = 0;
    let elements = 0;
    let atCompoundStart = true;
    let i = 0;

    const add = best => {
        ids += best[0];
        classes += best[1];
        elements += best[2];
    };

    while (i < selector.length) {
        const character = selector[i];

        if (/\s/.test(character) || character === ">" || character === "+" || character === "~" || character === ",") {
            atCompoundStart = true;
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            i = skipString(selector, i) + 1;
            continue;
        }

        if (character === "#") {
            ids++;
            i = readIdentifierEnd(selector, i + 1);
            atCompoundStart = false;
            continue;
        }

        if (character === ".") {
            classes++;
            i = readIdentifierEnd(selector, i + 1);
            atCompoundStart = false;
            continue;
        }

        if (character === "[") {
            classes++;
            i++;

            while (i < selector.length && selector[i] !== "]") {
                if (selector[i] === "\\") i++;
                else if (selector[i] === '"' || selector[i] === "'") {
                    i = skipString(selector, i);
                }

                i++;
            }

            i++;
            atCompoundStart = false;
            continue;
        }

        if (character === ":") {
            const isPseudoElement = selector[i + 1] === ":";

            i += isPseudoElement ? 2 : 1;

            const nameStart = i;

            i = readIdentifierEnd(selector, i);

            const name = selector.slice(nameStart, i).toLowerCase();
            let args = null;

            if (selector[i] === "(") {
                const closing = findMatchingParenthesis(selector, i);

                if (closing === -1) {
                    args = selector.slice(i + 1);
                    i = selector.length;
                } else {
                    args = selector.slice(i + 1, closing);
                    i = closing + 1;
                }
            }

            if (isPseudoElement || (args === null && LEGACY_PSEUDO_ELEMENTS.has(name))) {
                elements++;

                if (args !== null && (name === "slotted" || name === "cue" || name === "cue-region")) {
                    add(getMaxSpecificity(splitSelectors(args)));
                }
            } else if (name === "where") {
                // contributes nothing
            } else if (
                args !== null &&
                ["is", "not", "has", "matches", "-webkit-any", "-moz-any"].includes(name)
            ) {
                add(getMaxSpecificity(splitSelectors(args)));
            } else if (
                args !== null &&
                (name === "nth-child" || name === "nth-last-child")
            ) {
                classes++;

                const ofMatch = args.match(/\sof\s+([\s\S]+)$/i);

                if (ofMatch) add(getMaxSpecificity(splitSelectors(ofMatch[1])));
            } else if (
                args !== null &&
                (name === "host" || name === "host-context")
            ) {
                classes++;
                add(getMaxSpecificity(splitSelectors(args)));
            } else if (name) {
                classes++;
            }

            atCompoundStart = false;
            continue;
        }

        if (character === "*") {
            i++;

            // namespace prefix: *|a
            if (selector[i] === "|" && selector[i + 1] !== "|") {
                i++;
                atCompoundStart = true;
            } else {
                atCompoundStart = false;
            }

            continue;
        }

        if (character === "&" || character === "|") {
            i++;
            continue;
        }

        if (/[a-zA-Z_\\-]/.test(character) || character.charCodeAt(0) > 127) {
            const end = readIdentifierEnd(selector, i);

            if (end === i) {
                i++;
                continue;
            }

            // ns|tag : the part before "|" is the namespace
            if (selector[end] === "|" && selector[end + 1] !== "|") {
                i = end + 1;
                atCompoundStart = true;
                continue;
            }

            if (atCompoundStart) elements++;

            atCompoundStart = false;
            i = end;
            continue;
        }

        i++;
    }

    return [ids, classes, elements];
}

function getMaxSpecificity(selectors) {
    return selectors.reduce((best, selector) => {
        const current = calculateSelectorSpecificity(selector);

        return compareSpecificity(current, best) > 0 ? current : best;
    }, [0, 0, 0]);
}

/* --- structured selectors --------------------------------------------- */

const STATE_PSEUDOS = new Set([
    ":hover", ":focus", ":focus-visible", ":focus-within", ":active",
    ":visited", ":link", ":target", ":checked", ":disabled", ":enabled",
    ":indeterminate", ":invalid", ":valid", ":placeholder-shown",
    ":open", ":popover-open", ":user-invalid", ":user-valid"
]);

const EXCLUSIVE_PSEUDOS = [
    [":link", ":visited"],
    [":enabled", ":disabled"],
    [":required", ":optional"],
    [":read-only", ":read-write"],
    [":valid", ":invalid"],
    [":in-range", ":out-of-range"]
];

const selectorCache = new Map();

function createCompound(combinator) {
    return {
        combinator,
        tag: null,
        ids: [],
        classes: [],
        attrs: [],
        pseudos: [],
        pseudoElements: [],
        tokens: new Set(),
        empty: true
    };
}

// Turn a complex selector into compounds joined by combinators
function parseComplexSelector(selector) {
    const cached = selectorCache.get(selector);

    if (cached) return cached;

    const compounds = [];
    let current = createCompound("");
    let combinator = "";
    let i = 0;

    const finishCompound = () => {
        if (!current.empty) compounds.push(current);
        current = createCompound(combinator);
    };

    while (i < selector.length) {
        const character = selector[i];

        if (/\s/.test(character) || character === ">" || character === "+" || character === "~") {
            let explicit = "";

            while (
                i < selector.length &&
                (/\s/.test(selector[i]) || ">+~".includes(selector[i]))
            ) {
                if (">+~".includes(selector[i])) explicit = selector[i];
                i++;
            }

            if (!current.empty) {
                combinator = explicit || " ";
                finishCompound();
            } else if (explicit) {
                combinator = explicit;
                current.combinator = explicit;
            }

            continue;
        }

        if (character === "#") {
            const end = readIdentifierEnd(selector, i + 1);
            const value = selector.slice(i, end);

            current.ids.push(value);
            current.tokens.add(value);
            current.empty = false;
            i = end;
            continue;
        }

        if (character === ".") {
            const end = readIdentifierEnd(selector, i + 1);
            const value = selector.slice(i, end);

            current.classes.push(value);
            current.tokens.add(value);
            current.empty = false;
            i = end;
            continue;
        }

        if (character === "[") {
            let end = i + 1;

            while (end < selector.length && selector[end] !== "]") {
                if (selector[end] === "\\") end++;
                else if (selector[end] === '"' || selector[end] === "'") {
                    end = skipString(selector, end);
                }

                end++;
            }

            const value = selector
                .slice(i, end + 1)
                .replace(/\s+/g, "")
                .replace(/'/g, '"');

            current.attrs.push(value);
            current.tokens.add(value);
            current.empty = false;
            i = end + 1;
            continue;
        }

        if (character === ":") {
            const isElement = selector[i + 1] === ":";
            const nameStart = i + (isElement ? 2 : 1);
            const nameEnd = readIdentifierEnd(selector, nameStart);
            const name = selector.slice(nameStart, nameEnd).toLowerCase();
            let end = nameEnd;
            let argument = "";

            if (selector[end] === "(") {
                const closing = findMatchingParenthesis(selector, end);
                const stop = closing === -1 ? selector.length : closing;

                argument = `(${selector.slice(end + 1, stop).trim()})`;
                end = closing === -1 ? selector.length : closing + 1;
            }

            if (isElement || (!argument && LEGACY_PSEUDO_ELEMENTS.has(name))) {
                current.pseudoElements.push(`::${name}${argument}`);
            } else {
                const text = `:${name}${argument}`;

                current.pseudos.push({ name: `:${name}`, argument, text });
                current.tokens.add(text);
            }

            current.empty = false;
            i = end;
            continue;
        }

        if (character === "*") {
            i++;
            current.empty = false;

            if (selector[i] === "|" && selector[i + 1] !== "|") i++;

            continue;
        }

        if (character === "&") {
            current.tokens.add("&");
            current.empty = false;
            i++;
            continue;
        }

        const end = readIdentifierEnd(selector, i);

        if (end === i) {
            i++;
            continue;
        }

        if (selector[end] === "|" && selector[end + 1] !== "|") {
            i = end + 1;
            current.empty = false;
            continue;
        }

        current.tag = selector.slice(i, end).toLowerCase();
        current.empty = false;
        i = end;
    }

    if (!current.empty) compounds.push(current);

    const subject = compounds[compounds.length - 1] || createCompound("");
    const parsed = {
        compounds,
        subject,
        pseudoElement: subject.pseudoElements.join(""),
        hasState: subject.pseudos.some(pseudo => STATE_PSEUDOS.has(pseudo.name))
    };

    if (selectorCache.size > 20000) selectorCache.clear();
    selectorCache.set(selector, parsed);

    return parsed;
}

// Every token and tag of `inner` is also present in `outer`
function compoundContains(outer, inner) {
    if (inner.tag && inner.tag !== outer.tag) return false;

    for (const token of inner.tokens) {
        if (!outer.tokens.has(token)) return false;
    }

    return true;
}

// True when every element matched by `narrow` is also matched by `broad`
function selectorImplies(narrow, broad) {
    const a = narrow.compounds;
    const b = broad.compounds;

    if (b.length === 0 || a.length < b.length) return false;

    for (let k = 1; k <= b.length; k++) {
        const outer = a[a.length - k];
        const inner = b[b.length - k];

        if (!compoundContains(outer, inner)) return false;

        if (k < b.length) {
            const outerCombinator = a[a.length - k].combinator;
            const innerCombinator = b[b.length - k].combinator;

            const compatible =
                outerCombinator === innerCombinator ||
                (innerCombinator === " " && outerCombinator === ">");

            if (!compatible) return false;
        }
    }

    return true;
}

// A single "simple" token used inside :not(...)
function getNegatedToken(pseudo) {
    if (pseudo.name !== ":not" || !pseudo.argument) return null;

    const inner = pseudo.argument.slice(1, -1).trim();

    if (/^[.#][\w-]+$/.test(inner) || /^:[\w-]+$/.test(inner)) return inner;
    if (/^[a-zA-Z][\w-]*$/.test(inner)) return inner.toLowerCase();

    return null;
}

function compoundsContradict(a, b) {
    if (a.tag && b.tag && a.tag !== b.tag) return true;

    const ids = new Set([...a.ids, ...b.ids]);

    if (ids.size > 1) return true;

    const readAttribute = value => value.match(/^\[([^~|^$*=\]]+)="?([^"\]]*)"?\]$/);

    for (const first of a.attrs) {
        const firstMatch = readAttribute(first);

        if (!firstMatch) continue;

        for (const second of b.attrs) {
            const secondMatch = readAttribute(second);

            if (
                secondMatch &&
                secondMatch[1] === firstMatch[1] &&
                secondMatch[2] !== firstMatch[2]
            ) {
                return true;
            }
        }
    }

    const hasToken = (compound, token) =>
        compound.tokens.has(token) || compound.tag === token;

    for (const [first, second] of [[a, b], [b, a]]) {
        for (const pseudo of first.pseudos) {
            const negated = getNegatedToken(pseudo);

            if (negated && hasToken(second, negated)) return true;
        }
    }

    for (const [x, y] of EXCLUSIVE_PSEUDOS) {
        if (
            (a.tokens.has(x) && b.tokens.has(y)) ||
            (a.tokens.has(y) && b.tokens.has(x))
        ) {
            return true;
        }
    }

    return false;
}

// How do two selectors relate?
//   disjoint  – can never match the same element
//   same      – match exactly the same elements
//   a-narrower / b-narrower – one always matches whenever the other does
//   possible  – both can match one element (only reported for simple ones)
function relateSelectors(first, second) {
    if (first.pseudoElement !== second.pseudoElement) {
        return { kind: "disjoint" };
    }

    if (compoundsContradict(first.subject, second.subject)) {
        return { kind: "disjoint" };
    }

    const firstImpliesSecond = selectorImplies(first, second);
    const secondImpliesFirst = selectorImplies(second, first);

    if (firstImpliesSecond && secondImpliesFirst) return { kind: "same" };
    if (firstImpliesSecond) return { kind: "a-narrower" };
    if (secondImpliesFirst) return { kind: "b-narrower" };

    let shared = false;

    for (const token of first.subject.tokens) {
        if (second.subject.tokens.has(token)) shared = true;
    }

    return {
        kind: "possible",
        shared,
        simple: first.compounds.length === 1 && second.compounds.length === 1
    };
}

// Could two selectors ever match the same element?
function selectorsCanMatchSameElement(first, second) {
    return relateSelectors(
        parseComplexSelector(first),
        parseComplexSelector(second)
    ).kind !== "disjoint";
}

/* ==========================================================================
   3. PROPERTIES
   ========================================================================== */

const SHORTHAND_MAP = {
    margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
    padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
    inset: ["top", "right", "bottom", "left"],
    "border-width": ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"],
    "border-style": ["border-top-style", "border-right-style", "border-bottom-style", "border-left-style"],
    "border-color": ["border-top-color", "border-right-color", "border-bottom-color", "border-left-color"],
    "border-top": ["border-top-width", "border-top-style", "border-top-color"],
    "border-right": ["border-right-width", "border-right-style", "border-right-color"],
    "border-bottom": ["border-bottom-width", "border-bottom-style", "border-bottom-color"],
    "border-left": ["border-left-width", "border-left-style", "border-left-color"],
    border: ["border-width", "border-style", "border-color"],
    "border-radius": ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"],
    outline: ["outline-width", "outline-style", "outline-color"],
    background: ["background-color", "background-image", "background-position", "background-size", "background-repeat", "background-origin", "background-clip", "background-attachment"],
    font: ["font-style", "font-variant", "font-weight", "font-stretch", "font-size", "line-height", "font-family"],
    flex: ["flex-grow", "flex-shrink", "flex-basis"],
    "flex-flow": ["flex-direction", "flex-wrap"],
    gap: ["row-gap", "column-gap"],
    "grid-gap": ["row-gap", "column-gap"],
    overflow: ["overflow-x", "overflow-y"],
    "list-style": ["list-style-type", "list-style-position", "list-style-image"],
    transition: ["transition-property", "transition-duration", "transition-timing-function", "transition-delay"],
    animation: ["animation-name", "animation-duration", "animation-timing-function", "animation-delay", "animation-iteration-count", "animation-direction", "animation-fill-mode", "animation-play-state"],
    "text-decoration": ["text-decoration-line", "text-decoration-style", "text-decoration-color", "text-decoration-thickness"],
    columns: ["column-width", "column-count"],
    "place-items": ["align-items", "justify-items"],
    "place-content": ["align-content", "justify-content"],
    "place-self": ["align-self", "justify-self"],
    "grid-template": ["grid-template-rows", "grid-template-columns", "grid-template-areas"]
};

const expandedProperties = new Map();

// Every longhand a property sets (a longhand expands to itself)
function expandProperty(property) {
    if (expandedProperties.has(property)) return expandedProperties.get(property);

    const children = SHORTHAND_MAP[property];
    const result = children
        ? [...new Set(children.flatMap(expandProperty))]
        : [property];

    expandedProperties.set(property, result);

    return result;
}

const KNOWN_PROPERTIES = new Set(`
accent-color align-content align-items align-self alignment-baseline all anchor-name animation animation-composition animation-delay animation-direction animation-duration animation-fill-mode animation-iteration-count animation-name animation-play-state animation-range animation-timeline animation-timing-function appearance aspect-ratio backdrop-filter backface-visibility background background-attachment background-blend-mode background-clip background-color background-image background-origin background-position background-position-x background-position-y background-repeat background-size baseline-shift block-size border border-block border-block-color border-block-end border-block-end-color border-block-end-style border-block-end-width border-block-start border-block-start-color border-block-start-style border-block-start-width border-block-style border-block-width border-bottom border-bottom-color border-bottom-left-radius border-bottom-right-radius border-bottom-style border-bottom-width border-collapse border-color border-end-end-radius border-end-start-radius border-image border-image-outset border-image-repeat border-image-slice border-image-source border-image-width border-inline border-inline-color border-inline-end border-inline-end-color border-inline-end-style border-inline-end-width border-inline-start border-inline-start-color border-inline-start-style border-inline-start-width border-inline-style border-inline-width border-left border-left-color border-left-style border-left-width border-radius border-right border-right-color border-right-style border-right-width border-spacing border-start-end-radius border-start-start-radius border-style border-top border-top-color border-top-left-radius border-top-right-radius border-top-style border-top-width border-width bottom box-decoration-break box-shadow box-sizing break-after break-before break-inside caption-side caret caret-color clear clip clip-path clip-rule color color-interpolation color-interpolation-filters color-scheme column-count column-fill column-gap column-rule column-rule-color column-rule-style column-rule-width column-span column-width columns contain contain-intrinsic-block-size contain-intrinsic-height contain-intrinsic-inline-size contain-intrinsic-size contain-intrinsic-width container container-name container-type content content-visibility counter-increment counter-reset counter-set cursor cx cy d direction display dominant-baseline empty-cells fill fill-opacity fill-rule filter flex flex-basis flex-direction flex-flow flex-grow flex-shrink flex-wrap float flood-color flood-opacity font font-family font-feature-settings font-kerning font-language-override font-optical-sizing font-palette font-size font-size-adjust font-stretch font-style font-synthesis font-variant font-variant-alternates font-variant-caps font-variant-east-asian font-variant-ligatures font-variant-numeric font-variant-position font-variation-settings font-weight forced-color-adjust gap grid grid-area grid-auto-columns grid-auto-flow grid-auto-rows grid-column grid-column-end grid-column-gap grid-column-start grid-gap grid-row grid-row-end grid-row-gap grid-row-start grid-template grid-template-areas grid-template-columns grid-template-rows hanging-punctuation height hyphenate-character hyphens image-orientation image-rendering image-resolution initial-letter inline-size inset inset-block inset-block-end inset-block-start inset-inline inset-inline-end inset-inline-start isolation justify-content justify-items justify-self left letter-spacing lighting-color line-break line-clamp line-height list-style list-style-image list-style-position list-style-type margin margin-block margin-block-end margin-block-start margin-bottom margin-inline margin-inline-end margin-inline-start margin-left margin-right margin-top marker marker-end marker-mid marker-start mask mask-border mask-clip mask-composite mask-image mask-mode mask-origin mask-position mask-repeat mask-size mask-type max-block-size max-height max-inline-size max-width min-block-size min-height min-inline-size min-width mix-blend-mode object-fit object-position offset offset-anchor offset-distance offset-path offset-position offset-rotate opacity order orphans outline outline-color outline-offset outline-style outline-width overflow overflow-anchor overflow-block overflow-clip-margin overflow-inline overflow-wrap overflow-x overflow-y overlay overscroll-behavior overscroll-behavior-block overscroll-behavior-inline overscroll-behavior-x overscroll-behavior-y padding padding-block padding-block-end padding-block-start padding-bottom padding-inline padding-inline-end padding-inline-start padding-left padding-right padding-top page page-break-after page-break-before page-break-inside paint-order perspective perspective-origin place-content place-items place-self pointer-events position position-anchor position-area position-try position-try-fallbacks position-try-order position-visibility print-color-adjust quotes r resize right rotate row-gap ruby-align ruby-position rx ry scale scroll-behavior scroll-margin scroll-margin-block scroll-margin-bottom scroll-margin-inline scroll-margin-left scroll-margin-right scroll-margin-top scroll-padding scroll-padding-block scroll-padding-bottom scroll-padding-inline scroll-padding-left scroll-padding-right scroll-padding-top scroll-snap-align scroll-snap-stop scroll-snap-type scroll-timeline scroll-timeline-axis scroll-timeline-name scrollbar-color scrollbar-gutter scrollbar-width shape-image-threshold shape-margin shape-outside shape-rendering speak stop-color stop-opacity stroke stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width tab-size table-layout text-align text-align-last text-anchor text-combine-upright text-decoration text-decoration-color text-decoration-line text-decoration-skip-ink text-decoration-style text-decoration-thickness text-emphasis text-emphasis-color text-emphasis-position text-emphasis-style text-indent text-justify text-orientation text-overflow text-rendering text-shadow text-size-adjust text-transform text-underline-offset text-underline-position text-wrap text-wrap-mode text-wrap-style top touch-action transform transform-box transform-origin transform-style transition transition-behavior transition-delay transition-duration transition-property transition-timing-function translate unicode-bidi user-select vertical-align view-timeline view-timeline-axis view-timeline-inset view-timeline-name view-transition-name visibility white-space white-space-collapse widows width will-change word-break word-spacing word-wrap writing-mode x y z-index zoom
src font-display unicode-range ascent-override descent-override line-gap-override size-adjust syntax inherits initial-value
`.split(/\s+/).filter(Boolean));

function suggestProperty(property) {
    let best = null;
    let bestDistance = 3;
    const limit = property.length <= 5 ? 1 : 2;

    for (const known of KNOWN_PROPERTIES) {
        const distance = levenshtein(property, known);

        if (distance < bestDistance) {
            best = known;
            bestDistance = distance;
        }
    }

    return best && bestDistance <= limit ? best : null;
}

const VENDOR_PREFIX = /^-(?:webkit|moz|ms|o)-/i;
const MODERN_VALUE = /\b(?:calc|clamp|min|max|var|env|oklch|oklab|lab|lch|color-mix|color|light-dark|image-set|anchor|attr)\(|\d(?:dvh|dvw|svh|svw|lvh|lvw|dvi|dvb|svi|svb|lvi|lvb|cqw|cqh|cqi|cqb|cqmin|cqmax)\b/i;

// "display: -webkit-box; display: flex;" is a deliberate fallback, not a mistake
function isFallbackPair(earlier, later) {
    if (VENDOR_PREFIX.test(earlier) || VENDOR_PREFIX.test(later)) return true;
    if (MODERN_VALUE.test(later) && !MODERN_VALUE.test(earlier)) return true;

    return false;
}

/* ==========================================================================
   4. STYLESHEET PARSER
   ========================================================================== */

const GROUPING_AT_RULES = new Set([
    "media",
    "supports",
    "container",
    "layer",
    "scope",
    "starting-style",
    "document",
    "-moz-document"
]);

const KEYFRAME_AT_RULES = new Set([
    "keyframes",
    "-webkit-keyframes",
    "-moz-keyframes"
]);

// Split a block body into declarations (statements) and nested blocks
function scanBlock(text, base) {
    const items = [];
    let position = 0;

    while (position < text.length) {
        while (
            position < text.length &&
            (/\s/.test(text[position]) || text[position] === ";")
        ) {
            position++;
        }

        if (position >= text.length) break;

        if (text[position] === "}") {
            items.push({ kind: "stray", start: base + position });
            position++;
            continue;
        }

        const index = findTopLevel(text, position, "{;}");

        if (index === -1) {
            items.push({
                kind: "stmt",
                text: text.slice(position),
                start: base + position
            });
            break;
        }

        const character = text[index];

        if (character === ";") {
            items.push({
                kind: "stmt",
                text: text.slice(position, index),
                start: base + position
            });
            position = index + 1;
            continue;
        }

        if (character === "}") {
            if (text.slice(position, index).trim()) {
                items.push({
                    kind: "stmt",
                    text: text.slice(position, index),
                    start: base + position
                });
            }

            items.push({ kind: "stray", start: base + index });
            position = index + 1;
            continue;
        }

        const prelude = text.slice(position, index);
        const closing = findClosingBrace(text, index);
        const closed = closing !== -1;
        const end = closed ? closing : text.length;

        items.push({
            kind: "block",
            prelude: prelude.trim(),
            preludeStart: base + position + (prelude.length - prelude.trimStart().length),
            openAt: base + index,
            body: text.slice(index + 1, end),
            bodyStart: base + index + 1,
            closed
        });

        position = closed ? closing + 1 : text.length;
    }

    return items;
}

// Does the value hide another "property:" – i.e. a forgotten semicolon?
function hasMissingSemicolon(value) {
    let flat = "";

    for (let i = 0; i < value.length; i++) {
        const character = value[i];

        if (character === '"' || character === "'") {
            i = skipString(value, i);
            continue;
        }

        if (character === "(") {
            const closing = findMatchingParenthesis(value, i);

            if (closing === -1) break;

            i = closing;
            continue;
        }

        flat += character;
    }

    if (/progid:/i.test(flat)) return false;

    return /(?:^|\s)-?[a-z][a-z-]*\s*:(?!:)\s*\S/i.test(flat.trim().replace(/^[^\s]+\s*/, " "));
}

// Replace "&" in a nested selector with each parent selector
function resolveNestedSelectors(nestedPrelude, parents) {
    const children = splitSelectors(nestedPrelude);

    if (!parents || parents.length === 0) return children;

    const resolved = [];

    children.forEach(child => {
        const trimmed = child.trim();

        parents.forEach(parent => {
            if (trimmed.includes("&")) {
                resolved.push(trimmed.replaceAll("&", parent));
            } else if (/^[>+~]/.test(trimmed)) {
                resolved.push(`${parent} ${trimmed}`);
            } else {
                resolved.push(`${parent} ${trimmed}`);
            }
        });
    });

    return resolved.slice(0, 200);
}

function getContextLayerNames(context) {
    return context
        .map(item => item.match(/^@layer\s+([^\s{]+)/i)?.[1])
        .filter(Boolean);
}

// Parse stylesheet into rules plus project-level facts
function parseStylesheet(css) {
    const source = String(css ?? "");
    const stripped = stripComments(source);
    const text = stripped.text;
    const lineAt = createLineLookup(text);

    const rules = [];
    const warnings = [];
    const warningLines = new Map();
    const diagnostics = [];
    const layerOrder = [];
    const keyframesDefined = new Map();
    const registeredProperties = new Set();
    let anonymousLayers = 0;

    const warn = (message, offset) => {
        const line = offset === undefined ? undefined : lineAt(offset);

        if (!warnings.includes(message)) {
            warnings.push(message);
            warningLines.set(message, line);
        }
    };

    const registerLayer = path => {
        if (path && !layerOrder.includes(path)) layerOrder.push(path);
    };

    if (stripped.unterminated) warn("Unterminated comment: a \"/*\" is never closed.");

    // Parse one declaration statement
    function parseDeclaration(statement, selectorLabel, order) {
        const raw = statement.text;
        const leading = raw.length - raw.trimStart().length;
        const trimmed = raw.trim();
        const offset = statement.start + leading;

        if (!trimmed || trimmed.startsWith("@")) return null;

        const colonIndex = trimmed.indexOf(":");

        if (colonIndex === -1) {
            warn(`Possible invalid declaration in "${selectorLabel}": "${trimmed}".`, offset);
            return null;
        }

        const rawProperty = trimmed.slice(0, colonIndex).trim();
        let value = trimmed.slice(colonIndex + 1).trim();

        if (!rawProperty || !value) {
            warn(`Incomplete declaration in "${selectorLabel}": "${trimmed}".`, offset);
            return null;
        }

        if (!/^--[\w-]+$|^-?[a-zA-Z_][\w-]*$/.test(rawProperty)) {
            warn(`Possible invalid CSS property in "${selectorLabel}": "${rawProperty}".`, offset);
            return null;
        }

        const isCustom = rawProperty.startsWith("--");
        const property = isCustom ? rawProperty : rawProperty.toLowerCase();
        const important = /!\s*important\s*$/i.test(value);

        value = value.replace(/!\s*important\s*$/i, "").trim();

        if (!value) {
            warn(`Missing value for "${property}" in "${selectorLabel}".`, offset);
            return null;
        }

        if (!isCustom && hasMissingSemicolon(value)) {
            diagnostics.push({
                type: "syntax-warning",
                severity: "error",
                selector: selectorLabel,
                title: "Missing semicolon",
                description: `The value of "${property}" appears to contain another declaration ("${value.replace(/\s+/g, " ").slice(0, 80)}"). A ";" is probably missing.`,
                line: lineAt(offset)
            });
        }

        return {
            property,
            value,
            important,
            order,
            line: lineAt(offset)
        };
    }

    // Build the declaration structures for one rule body
    function buildDeclarations(statements, selectorLabel) {
        const declarationList = [];
        const propertyMap = new Map();
        const declarations = {};

        statements.forEach(statement => {
            const declaration = parseDeclaration(
                statement,
                selectorLabel,
                declarationList.length
            );

            if (!declaration) return;

            declarationList.push(declaration);

            if (!propertyMap.has(declaration.property)) {
                propertyMap.set(declaration.property, []);
            }

            propertyMap.get(declaration.property).push(declaration);

            const previous = declarations[declaration.property];

            // later wins, unless an earlier !important beats a normal one
            if (
                !previous ||
                declaration.important ||
                !previous.important
            ) {
                declarations[declaration.property] = {
                    value: declaration.value,
                    important: declaration.important,
                    order: declaration.order,
                    line: declaration.line
                };
            }
        });

        const duplicateDeclarations = [];

        propertyMap.forEach((items, property) => {
            if (items.length < 2) return;

            const values = [...new Set(items.map(item => item.value))];
            let kind = "conflict";

            if (values.length === 1) {
                kind = "identical";
            } else {
                let allFallbacks = true;

                for (let i = 1; i < values.length; i++) {
                    if (!isFallbackPair(values[i - 1], values[i])) allFallbacks = false;
                }

                if (allFallbacks) kind = "fallback";
            }

            duplicateDeclarations.push({ property, declarations: items, kind });
        });

        return { declarations, declarationList, duplicateDeclarations };
    }

    // Style rule, including nested rules and nested conditional at-rules
    function processStyleRule(selectors, displaySelector, body, bodyStart, context, line) {
        const items = scanBlock(body, bodyStart);
        const statements = [];
        const nestedBlocks = [];

        items.forEach(item => {
            if (item.kind === "stmt") {
                statements.push(item);
            } else if (item.kind === "block") {
                if (/^--[\w-]+\s*:$/.test(item.prelude)) {
                    statements.push({
                        kind: "stmt",
                        text: `${item.prelude}{${item.body}}`,
                        start: item.preludeStart
                    });
                } else {
                    nestedBlocks.push(item);
                }
            }
        });

        const parsed = buildDeclarations(statements, displaySelector);

        const rule = {
            selector: displaySelector,
            selectors,
            declarations: parsed.declarations,
            declarationList: parsed.declarationList,
            duplicateDeclarations: parsed.duplicateDeclarations,
            order: rules.length,
            context: [...context],
            line,
            hasNested: nestedBlocks.length > 0
        };

        rules.push(rule);

        nestedBlocks.forEach(block => {
            if (!block.closed) {
                warn(`Missing closing brace '}' for "${block.prelude}" (opened on line ${lineAt(block.openAt)}).`, block.openAt);
            }

            if (block.prelude.startsWith("@")) {
                const name = (block.prelude.match(/^@([\w-]+)/)?.[1] || "").toLowerCase();

                if (GROUPING_AT_RULES.has(name)) {
                    processStyleRule(
                        selectors,
                        displaySelector,
                        block.body,
                        block.bodyStart,
                        [...context, block.prelude.replace(/\s+/g, " ")],
                        lineAt(block.preludeStart)
                    );
                }

                return;
            }

            const nestedSelectors = resolveNestedSelectors(block.prelude, selectors);

            processStyleRule(
                nestedSelectors,
                nestedSelectors.join(", "),
                block.body,
                block.bodyStart,
                context,
                lineAt(block.preludeStart)
            );
        });
    }

    function walk(sheetText, base, context) {
        const items = scanBlock(sheetText, base);

        items.forEach(item => {
            if (item.kind === "stray") {
                warn("Unexpected closing brace '}'.", item.start);
                return;
            }

            if (item.kind === "stmt") {
                const statement = item.text.trim();

                if (!statement) return;

                if (statement.startsWith("@")) {
                    const name = (statement.match(/^@([\w-]+)/)?.[1] || "").toLowerCase();

                    if (name === "layer") {
                        const parent = getContextLayerNames(context);

                        statement
                            .replace(/^@layer\s*/i, "")
                            .split(",")
                            .map(part => part.trim())
                            .filter(Boolean)
                            .forEach(layer => registerLayer([...parent, layer].join(".")));
                    }

                    return;
                }

                warn(`Missing block for CSS rule: "${statement}".`, item.start);
                return;
            }

            const prelude = item.prelude;

            if (!item.closed) {
                warn(
                    `Missing closing brace '}' for "${prelude.slice(0, 60)}" (opened on line ${lineAt(item.openAt)}).`,
                    item.openAt
                );
            }

            if (!prelude) return;

            if (prelude.startsWith("@")) {
                const name = (prelude.match(/^@([\w-]+)/)?.[1] || "").toLowerCase();

                if (name === "layer") {
                    const named = prelude.match(/^@layer\s+([^\s{]+)/i)?.[1];
                    const layerName = named || `(anonymous-${++anonymousLayers})`;
                    const parent = getContextLayerNames(context);

                    registerLayer([...parent, layerName].join("."));

                    walk(
                        item.body,
                        item.bodyStart,
                        [...context, `@layer ${layerName}`]
                    );
                } else if (GROUPING_AT_RULES.has(name)) {
                    walk(
                        item.body,
                        item.bodyStart,
                        [...context, prelude.replace(/\s+/g, " ")]
                    );
                } else if (KEYFRAME_AT_RULES.has(name)) {
                    const keyframeName = prelude
                        .replace(/^@[\w-]+\s*/, "")
                        .replace(/^["']|["']$/g, "")
                        .trim();

                    if (keyframeName && !keyframesDefined.has(keyframeName)) {
                        keyframesDefined.set(keyframeName, lineAt(item.preludeStart));
                    }
                } else if (name === "property") {
                    const propertyName = prelude.replace(/^@property\s*/i, "").trim();

                    if (propertyName.startsWith("--")) registeredProperties.add(propertyName);
                }

                return;
            }

            const selectors = splitSelectors(prelude);
            const emptyEntries = splitTopLevel(prelude, ",", true).some(part => !part);

            if (emptyEntries) {
                diagnostics.push({
                    type: "syntax-warning",
                    severity: "error",
                    selector: prelude,
                    title: "CSS syntax problem",
                    description: `The selector list "${prelude.replace(/\s+/g, " ")}" contains an empty selector (check for a stray or trailing comma).`,
                    line: lineAt(item.preludeStart)
                });
            }

            validateSelectorSyntax(prelude, lineAt(item.preludeStart));

            processStyleRule(
                selectors,
                prelude,
                item.body,
                item.bodyStart,
                context,
                lineAt(item.preludeStart)
            );
        });
    }

    function validateSelectorSyntax(prelude, line) {
        splitSelectors(prelude).forEach(selector => {
            let round = 0;
            let square = 0;

            for (let i = 0; i < selector.length; i++) {
                const character = selector[i];

                if (character === "\\") { i++; continue; }
                if (character === '"' || character === "'") { i = skipString(selector, i); continue; }
                if (character === "(") round++;
                if (character === ")") round--;
                if (character === "[") square++;
                if (character === "]") square--;
            }

            let problem = "";

            if (round !== 0) problem = "unbalanced parentheses";
            else if (square !== 0) problem = "unbalanced square brackets";
            else if (/[>+~]\s*$/.test(selector)) problem = "it ends with a combinator";
            else if (/[>+~]\s*[>+~]/.test(selector.replace(/\[[^\]]*\]|\([^)]*\)/g, ""))) {
                problem = "two combinators in a row";
            }

            if (problem) {
                diagnostics.push({
                    type: "syntax-warning",
                    severity: "error",
                    selector,
                    title: "CSS syntax problem",
                    description: `The selector "${selector}" is invalid: ${problem}.`,
                    line
                });
            }
        });
    }

    walk(text, 0, []);

    return {
        rules,
        warnings,
        warningLines,
        diagnostics,
        layerOrder,
        keyframesDefined,
        registeredProperties,
        lineAt
    };
}

// Parsing is the most expensive step, so the latest result is reused
let lastSource = null;
let lastModel = null;

function getModel(css) {
    if (css && typeof css === "object" && Array.isArray(css.rules)) return css;

    const source = String(css ?? "");

    if (source === lastSource) return lastModel;

    lastModel = parseStylesheet(source);
    lastSource = source;

    return lastModel;
}

function getCSSRules(css) {
    return getModel(css).rules;
}

function getSelectors(css) {
    const selectors = [];

    getCSSRules(css).forEach(rule => {
        selectors.push(...rule.selectors);
    });

    return selectors;
}

function getContextKey(rule) {
    return rule.context.join(" > ");
}

// Selectors that appear more than once in the same context
function getDuplicateSelectors(css) {
    const seen = new Map();

    getCSSRules(css).forEach(rule => {
        rule.selectors.forEach(selector => {
            const key = `${getContextKey(rule)}::${normalizeSelector(selector)}`;
            const entry = seen.get(key) || { selector, count: 0 };

            entry.count++;
            seen.set(key, entry);
        });
    });

    return [...seen.values()]
        .filter(entry => entry.count > 1)
        .map(entry => entry.selector);
}

function getCSSWarnings(css) {
    return getModel(css).warnings;
}

/* ==========================================================================
   5. CASCADE ENGINE
   ========================================================================== */

// Collect one entry per (selector x property) so rules can be compared
function buildCascadeEntries(model) {
    const entries = [];

    model.rules.forEach((rule, ruleIndex) => {
        const conditions = rule.context.filter(item => !/^@layer\s/i.test(item));
        const layerNames = getContextLayerNames(rule.context);
        const layer = layerNames.length ? layerNames.join(".") : null;
        const layerRank = layer === null ? -1 : model.layerOrder.indexOf(layer);

        rule.selectors.forEach(selector => {
            const parsed = parseComplexSelector(selector);
            const specificity = calculateSelectorSpecificity(selector);

            Object.entries(rule.declarations).forEach(([property, data]) => {
                const normalWeight = layer === null ? Infinity : layerRank;
                const importantWeight = layer === null ? -Infinity : -layerRank;

                entries.push({
                    selector,
                    parsed,
                    specificity,
                    property,
                    longhands: expandProperty(property),
                    value: data.value,
                    important: data.important,
                    order: rule.order,
                    declarationOrder: data.order,
                    ruleIndex,
                    conditions,
                    conditionKey: conditions.join(" > "),
                    layer,
                    layerNormal: normalWeight,
                    layerWeight: data.important ? importantWeight : normalWeight,
                    line: data.line ?? rule.line
                });
            });
        });
    });

    return entries;
}

// > 0 when `first` wins the cascade
function comparePriority(first, second) {
    if (first.important !== second.important) {
        return first.important ? 1 : -1;
    }

    if (first.layerWeight !== second.layerWeight) {
        return first.layerWeight > second.layerWeight ? 1 : -1;
    }

    const specificity = compareSpecificity(first.specificity, second.specificity);

    if (specificity !== 0) return specificity;

    if (first.order !== second.order) return first.order > second.order ? 1 : -1;

    return first.declarationOrder > second.declarationOrder ? 1 : -1;
}

function relateConditions(first, second) {
    if (first.length === second.length) {
        return first.every((item, index) => item === second[index]) ? "equal" : "none";
    }

    const [shorter, longer, label] = first.length < second.length
        ? [first, second, "first-broader"]
        : [second, first, "second-broader"];

    return shorter.every((item, index) => item === longer[index]) ? label : "none";
}

function describeLayer(entry) {
    return entry.layer ? `@layer "${entry.layer}"` : "unlayered styles";
}

function explainWinner(winner, loser) {
    if (winner.important !== loser.important) {
        return `${winner.selector} wins because its declaration uses !important.`;
    }

    if (winner.layerWeight !== loser.layerWeight) {
        return `${winner.selector} wins because ${describeLayer(winner)} outrank${winner.layer ? "s" : ""} ${describeLayer(loser)}${winner.important ? " for !important declarations (layer priority is reversed)" : ""}.`;
    }

    if (compareSpecificity(winner.specificity, loser.specificity) !== 0) {
        return `${winner.selector} wins because it has higher specificity (${formatSpecificity(winner.specificity)} vs ${formatSpecificity(loser.specificity)}).`;
    }

    return `${winner.selector} wins because it appears later in the source order.`;
}

function suggestFix(winner, loser, scenario) {
    if (scenario === "conditional") {
        return `Move the conditional rule after "${winner.selector}" or give it equal or higher specificity; right now the base rule always wins, so the conditional value is never applied.`;
    }

    if (winner.important !== loser.important) {
        return `Prefer raising the specificity of "${loser.selector}" over using !important, or remove the !important from "${winner.selector}" if it is not required.`;
    }

    if (winner.layerWeight !== loser.layerWeight) {
        return `Move the declaration into the layer that should win, or change the @layer order.`;
    }

    if (compareSpecificity(winner.specificity, loser.specificity) !== 0) {
        return `Make "${loser.selector}" at least as specific as "${winner.selector}", simplify "${winner.selector}", or remove the declaration that can never apply.`;
    }

    return `Merge the rules or remove the redundant declaration.`;
}

const PAIR_BUDGET = 700000;
const MAX_CONFLICTS = 250;

// Find declarations that silently lose the cascade
function findCascadeConflicts(model) {
    const entries = buildCascadeEntries(model);
    const buckets = new Map();

    entries.forEach(entry => {
        entry.longhands.forEach(longhand => {
            if (!buckets.has(longhand)) buckets.set(longhand, []);
            buckets.get(longhand).push(entry);
        });
    });

    const conflicts = [];
    const seen = new Set();
    let budget = PAIR_BUDGET;
    let truncated = false;

    buckets.forEach((bucket, longhand) => {
        for (let i = 0; i < bucket.length; i++) {
            for (let j = i + 1; j < bucket.length; j++) {
                if (conflicts.length >= MAX_CONFLICTS) {
                    truncated = true;
                    return;
                }

                if (--budget < 0) {
                    truncated = true;
                    return;
                }

                const conflict = evaluatePair(bucket[i], bucket[j], longhand);

                if (!conflict) continue;

                const key = `${conflict.selectors.join("|")}|${conflict.property}|${conflict.title}`;

                if (seen.has(key)) continue;

                seen.add(key);
                conflicts.push(conflict);
            }
        }
    });

    return { conflicts, truncated };
}

function evaluatePair(first, second, longhand) {
    if (first.ruleIndex === second.ruleIndex) return null;

    // Same property and value: nothing to disagree about
    if (first.property === second.property && first.value === second.value) {
        return null;
    }

    const conditionRelation = relateConditions(first.conditions, second.conditions);

    if (conditionRelation === "none") return null;

    const relation = relateSelectors(first.parsed, second.parsed);

    if (relation.kind === "disjoint") return null;

    const sameCondition = conditionRelation === "equal";

    // Identical selector in the same context is the "repeated selector" check
    if (
        sameCondition &&
        first.layer === second.layer &&
        normalizeSelector(first.selector) === normalizeSelector(second.selector)
    ) {
        return null;
    }

    const certain = relation.kind !== "possible";

    if (!certain && !(relation.simple && relation.shared && sameCondition)) {
        return null;
    }

    const firstWins = comparePriority(first, second) > 0;
    const winner = firstWins ? first : second;
    const loser = firstWins ? second : first;

    // who would win if !important were ignored?
    const normalWinner = comparePriority(
        { ...first, important: false, layerWeight: first.layerNormal },
        { ...second, important: false, layerWeight: second.layerNormal }
    ) > 0 ? first : second;

    const laterEntry = first.order > second.order ? first : second;
    const importantDecides = winner.important && !loser.important && normalWinner !== winner;

    let severity = null;
    let title = "";
    let scenario = "";

    if (certain && !sameCondition) {
        // The rule with extra conditions (e.g. inside @media) is the "override"
        const conditional = conditionRelation === "first-broader" ? second : first;

        if (loser === conditional) {
            severity = "warning";
            title = "Conditional rule is overridden";
            scenario = "conditional";
        }
    } else if (certain && loser === laterEntry) {
        severity = "warning";
        title = importantDecides
            ? "Later declaration is overridden by !important"
            : "Later declaration is ignored";
        scenario = "later-loses";
    } else if (certain && importantDecides) {
        severity = "info";
        title = "!important decides the cascade";
        scenario = "important";
    } else if (!certain) {
        const stateLoses = loser.parsed.hasState && !winner.parsed.hasState;

        severity = stateLoses ? "warning" : "info";
        title = stateLoses
            ? "State style may be overridden"
            : "Selectors may collide on the same element";
        scenario = "possible";
    }

    if (!severity) return null;

    const sameProperty = first.property === second.property;
    const propertyLabel = sameProperty
        ? first.property
        : `${first.property} / ${second.property}`;

    const values = [first, second].map(
        entry => `${entry.value}${entry.important ? " !important" : ""}`
    );

    const parts = [
        `Property: ${propertyLabel}.`,
        `Values: ${values.join(" / ")}.`,
        `Likely winner: ${winner.selector}.`,
        `Specificity: ${first.selector} (${formatSpecificity(first.specificity)}) / ${second.selector} (${formatSpecificity(second.specificity)}).`,
        `Reason: ${explainWinner(winner, loser)}`
    ];

    if (scenario === "later-loses") {
        parts.push(`"${loser.selector}" (line ${loser.line}) is written later but never takes effect where "${winner.selector}" (line ${winner.line}) also matches.`);
    } else if (scenario === "conditional") {
        parts.push(`The rule inside ${loser.conditions.slice(-1)[0] || "a condition"} can never apply because "${winner.selector}" overrides it.`);
    } else if (scenario === "possible") {
        parts.push(`Both selectors can match the same element when it has all of their classes/attributes, so the result depends on specificity and order.`);
    }

    return {
        type: "cascade-conflict",
        severity,
        selector: `${first.selector} / ${second.selector}`,
        selectors: [first.selector, second.selector],
        title,
        description: parts.join(" "),
        suggestion: scenario === "possible" ? "" : suggestFix(winner, loser, scenario),
        property: sameProperty ? first.property : longhand,
        values: [first.value, second.value],
        fixable: sameProperty,
        line: first.line,
        lines: [first.line, second.line]
    };
}

function getCascadeConflicts(css) {
    return findCascadeConflicts(getModel(css)).conflicts;
}

// Same selector, same context, different values for a property
function getDeclarationConflicts(css) {
    const selectorMap = new Map();

    getCSSRules(css).forEach(rule => {
        rule.selectors.forEach(selector => {
            const key = `${getContextKey(rule)}::${normalizeSelector(selector)}`;

            if (!selectorMap.has(key)) {
                selectorMap.set(key, { selector, properties: new Map() });
            }

            const { properties } = selectorMap.get(key);

            Object.entries(rule.declarations).forEach(([property, data]) => {
                if (!properties.has(property)) properties.set(property, new Set());

                properties.get(property).add(data.value);
            });
        });
    });

    const conflicts = [];

    selectorMap.forEach(({ selector, properties }) => {
        properties.forEach((values, property) => {
            if (values.size > 1) {
                conflicts.push({ selector, property, values: [...values] });
            }
        });
    });

    return conflicts;
}

/* ==========================================================================
   6. LINT CHECKS
   ========================================================================== */

// Same selector declared in several rules of the same context
function getRepeatedSelectorIssues(model) {
    const groups = new Map();
    const issues = [];

    model.rules.forEach(rule => {
        const inThisRule = new Set();

        rule.selectors.forEach(selector => {
            const key = `${getContextKey(rule)}::${normalizeSelector(selector)}`;

            if (!groups.has(key)) {
                groups.set(key, { selector, rules: [], listedTwice: false });
            }

            const group = groups.get(key);

            if (inThisRule.has(key)) group.listedTwice = true;
            else group.rules.push(rule);

            inThisRule.add(key);
        });
    });

    groups.forEach(group => {
        const { selector, rules, listedTwice } = group;

        if (rules.length < 2 && !listedTwice) return;

        if (rules.length < 2) {
            issues.push({
                type: "repeated-selector",
                severity: "warning",
                selector,
                title: "Duplicate selector",
                description: `The selector "${selector}" is listed more than once in the same selector list.`,
                suggestion: "Remove the repeated entry from the selector list.",
                line: rules[0]?.line,
                conflicts: []
            });
            return;
        }

        const properties = new Map();

        rules.forEach(rule => {
            Object.entries(rule.declarations).forEach(([property, data]) => {
                if (!properties.has(property)) properties.set(property, []);

                properties.get(property).push({ ...data, property });
            });
        });

        const conflicts = [];
        const effective = [];

        properties.forEach((items, property) => {
            const values = [...new Set(items.map(item => item.value))];

            if (values.length < 2) return;

            const winner = items.reduce((best, current) => {
                if (current.important !== best.important) {
                    return current.important ? current : best;
                }

                return current.order >= best.order ? current : best;
            });

            conflicts.push({ property, values });
            effective.push(`${property} = ${winner.value}`);
        });

        const lines = rules.map(rule => rule.line).join(", ");
        const signature = rule => JSON.stringify(
            Object.entries(rule.declarations)
                .map(([property, data]) => [property, data.value, data.important])
                .sort()
        );
        const identical = rules.every(rule => signature(rule) === signature(rules[0]));

        let description;
        let suggestion;

        if (conflicts.length > 0) {
            description = `${conflicts
                .map(item => `${item.property}: ${item.values.join(" → ")}`)
                .join(" | ")}. Effective: ${effective.join(", ")}. Declared on lines ${lines}.`;
            suggestion = "Merge these rules into one and keep a single value per property.";
        } else if (identical) {
            description = `The selector "${selector}" is declared ${rules.length} times with identical declarations (lines ${lines}).`;
            suggestion = "Delete the duplicate rule.";
        } else {
            description = `The selector "${selector}" appears in ${rules.length} separate rules (lines ${lines}) with different properties.`;
            suggestion = "Consider merging them into one rule so the styles are easier to find.";
        }

        issues.push({
            type: "repeated-selector",
            severity: "warning",
            selector,
            title: conflicts.length > 0
                ? "Repeated selector with conflicting declarations"
                : "Duplicate selector",
            description,
            suggestion,
            line: rules[0].line,
            conflicts
        });
    });

    return issues;
}

function getDuplicateDeclarationIssues(model) {
    const issues = [];

    model.rules.forEach(rule => {
        rule.duplicateDeclarations.forEach(duplicate => {
            if (duplicate.kind === "fallback") return;

            const declarations = duplicate.declarations;

            const winner = declarations.reduce((best, current) => {
                if (current.important !== best.important) {
                    return current.important ? current : best;
                }

                return current.order > best.order ? current : best;
            });

            const values = declarations.map(item => item.value).join(" → ");
            const identical = duplicate.kind === "identical";

            issues.push({
                type: "duplicate-declaration",
                severity: "warning",
                selector: rule.selector,
                title: "Repeated CSS property",
                description: identical
                    ? `${duplicate.property}: ${values}. Effective value: ${winner.value}. The same value is declared ${declarations.length} times (lines ${declarations.map(item => item.line).join(", ")}).`
                    : `${duplicate.property}: ${values}. Effective value: ${winner.value}. Only the ${winner.important ? "!important " : "last "}declaration (line ${winner.line}) takes effect.`,
                suggestion: identical
                    ? "Remove the repeated declaration."
                    : "Keep one value, or use a deliberate fallback pattern (e.g. a vendor-prefixed value before the standard one).",
                property: duplicate.property,
                values: [...new Set(declarations.map(item => item.value))],
                line: declarations[0].line
            });
        });
    });

    return issues;
}

function getEmptyRuleIssues(model) {
    const issues = [];

    model.rules.forEach(rule => {
        if (rule.declarationList.length > 0 || rule.hasNested) return;

        issues.push({
            type: "empty-rule",
            severity: "warning",
            selector: rule.selector,
            title: "Empty CSS rule",
            description: `The selector "${rule.selector}" has no declarations.`,
            suggestion: "Remove the rule or add the intended declarations.",
            line: rule.line
        });
    });

    return issues;
}

// "margin-top: 4px; margin: 0;" – the longhand is silently reset
function getShorthandOverrideIssues(model) {
    const issues = [];

    model.rules.forEach(rule => {
        const list = rule.declarationList;
        const reported = new Set();

        list.forEach((later, laterIndex) => {
            const covered = SHORTHAND_MAP[later.property] ? expandProperty(later.property) : null;

            if (!covered) return;

            for (let i = 0; i < laterIndex; i++) {
                const earlier = list[i];

                if (earlier.property === later.property) continue;
                if (earlier.important && !later.important) continue;

                const earlierSet = expandProperty(earlier.property);

                if (!earlierSet.every(item => covered.includes(item))) continue;

                const key = `${earlier.property}>${later.property}`;

                if (reported.has(key)) continue;

                reported.add(key);

                issues.push({
                    type: "shorthand-override",
                    severity: "warning",
                    selector: rule.selector,
                    title: "Shorthand overrides earlier property",
                    description: `"${earlier.property}: ${earlier.value}" (line ${earlier.line}) is reset by the later shorthand "${later.property}: ${later.value}" (line ${later.line}) in the same rule, so it has no effect.`,
                    suggestion: `Put "${later.property}" before "${earlier.property}" so the specific value is applied after the shorthand.`,
                    property: earlier.property,
                    line: earlier.line
                });
            }
        });
    });

    return issues;
}

function findVariableUses(value, soft = false) {
    const uses = [];

    for (let i = 0; i < value.length; i++) {
        const character = value[i];

        if (character === "\\") {
            i++;
            continue;
        }

        if (character === '"' || character === "'") {
            i = skipString(value, i);
            continue;
        }

        if (value.slice(i, i + 4).toLowerCase() !== "var(") continue;
        if (i > 0 && /[\w-]/.test(value[i - 1])) continue;

        const openingIndex = i + 3;
        const closingIndex = findMatchingParenthesis(value, openingIndex);

        if (closingIndex === -1) continue;

        const content = value.slice(openingIndex + 1, closingIndex);
        const commaIndex = findTopLevel(content, 0, ",");
        const variable = (commaIndex === -1 ? content : content.slice(0, commaIndex)).trim();
        const fallback = commaIndex === -1 ? null : content.slice(commaIndex + 1);

        if (variable.startsWith("--")) {
            uses.push({
                variable,
                hasFallback: fallback !== null,
                soft
            });
        }

        if (fallback) uses.push(...findVariableUses(fallback, true));

        i = closingIndex;
    }

    return uses;
}

const ANIMATION_KEYWORDS = new Set([
    "none", "initial", "inherit", "unset", "revert", "revert-layer",
    "ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end",
    "infinite", "normal", "reverse", "alternate", "alternate-reverse",
    "forwards", "backwards", "both", "running", "paused", "auto"
]);

function findAnimationNames(property, value) {
    if (/var\(/i.test(value)) return [];

    const names = [];

    splitTopLevel(value, ",").forEach(animation => {
        if (property === "animation-name") {
            if (!ANIMATION_KEYWORDS.has(animation)) names.push(animation.replace(/^["']|["']$/g, ""));
            return;
        }

        const tokens = animation
            .replace(/\([^)]*\)/g, " ")
            .split(/\s+/)
            .filter(Boolean);

        tokens.forEach(token => {
            if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:m?s)?$/i.test(token)) return;
            if (ANIMATION_KEYWORDS.has(token.toLowerCase())) return;
            if (!/^[a-zA-Z_-][\w-]*$/.test(token)) return;

            names.push(token);
        });
    });

    return names;
}

// Facts a whole project shares (used so ZIP scans don't report variables
// that are declared in a different file)
function collectStylesheetFacts(css) {
    const model = getModel(css);
    const declaredVariables = new Set(model.registeredProperties);
    const usedVariables = new Set();
    const keyframesDefined = new Set(model.keyframesDefined.keys());
    const keyframesUsed = new Set();

    model.rules.forEach(rule => {
        rule.declarationList.forEach(declaration => {
            if (declaration.property.startsWith("--")) {
                declaredVariables.add(declaration.property);
            }

            findVariableUses(declaration.value).forEach(use => usedVariables.add(use.variable));

            if (declaration.property === "animation" || declaration.property === "animation-name") {
                findAnimationNames(declaration.property, declaration.value)
                    .forEach(name => keyframesUsed.add(name));
            }
        });
    });

    return { declaredVariables, usedVariables, keyframesDefined, keyframesUsed };
}

function createProjectContext(cssList) {
    const context = {
        declaredVariables: new Set(),
        usedVariables: new Set(),
        keyframesDefined: new Set(),
        keyframesUsed: new Set()
    };

    cssList.forEach(css => {
        const facts = collectStylesheetFacts(String(css ?? ""));

        Object.keys(context).forEach(key => {
            facts[key].forEach(item => context[key].add(item));
        });
    });

    return context;
}

function getCSSVariableIssues(css, options = {}) {
    const model = getModel(css);
    const project = options.project || null;
    const declaredVariables = new Map();
    const hardUses = new Map();
    const usedVariables = new Set();
    const dependencies = new Map();

    model.registeredProperties.forEach(name => declaredVariables.set(name, 0));

    model.rules.forEach(rule => {
        rule.declarationList.forEach(declaration => {
            const uses = findVariableUses(declaration.value);

            if (declaration.property.startsWith("--")) {
                if (!declaredVariables.has(declaration.property)) {
                    declaredVariables.set(declaration.property, declaration.line);
                }

                if (!dependencies.has(declaration.property)) {
                    dependencies.set(declaration.property, new Set());
                }

                uses.forEach(use => {
                    if (!use.soft) dependencies.get(declaration.property).add(use.variable);
                });
            }

            uses.forEach(use => {
                usedVariables.add(use.variable);

                if (!use.hasFallback && !use.soft && !hardUses.has(use.variable)) {
                    hardUses.set(use.variable, declaration.line);
                }
            });
        });
    });

    const issues = [];

    hardUses.forEach((line, variable) => {
        const declared =
            declaredVariables.has(variable) ||
            project?.declaredVariables.has(variable);

        if (declared) return;

        issues.push({
            type: "undefined-variable",
            severity: "warning",
            selector: "",
            title: "Undefined CSS variable",
            description: `The variable "${variable}" is used without a fallback (line ${line}) but no declaration was found${project ? " in this project" : ""}.`,
            suggestion: `Declare ${variable} (for example in :root) or add a fallback: var(${variable}, value).`,
            line
        });
    });

    declaredVariables.forEach((line, variable) => {
        if (usedVariables.has(variable) || project?.usedVariables.has(variable)) return;

        issues.push({
            type: "unused-variable",
            severity: "info",
            selector: "",
            title: "Unused CSS variable",
            description: `The variable "${variable}" is declared${line ? ` (line ${line})` : ""} but is not used with var()${project ? " anywhere in this project" : ""}. It may still be read from JavaScript.`,
            suggestion: "Remove it if nothing else reads it.",
            line
        });
    });

    // Circular references: --a: var(--b); --b: var(--a);
    const state = new Map();
    const reportedCycles = new Set();

    const visit = (variable, path) => {
        state.set(variable, 1);

        (dependencies.get(variable) || []).forEach(next => {
            if (!dependencies.has(next)) return;

            if (state.get(next) === 1) {
                const cycle = [...path.slice(path.indexOf(next)), next];
                const key = [...cycle].sort().join(",");

                if (reportedCycles.has(key)) return;

                reportedCycles.add(key);

                issues.push({
                    type: "circular-variable",
                    severity: "warning",
                    selector: "",
                    title: "Circular CSS variable reference",
                    description: `These variables depend on each other: ${cycle.join(" → ")}. A circular var() makes the value invalid at computed-value time.`,
                    suggestion: "Break the loop by giving one of the variables a literal value.",
                    line: declaredVariables.get(next)
                });
            } else if (!state.has(next)) {
                visit(next, [...path, next]);
            }
        });

        state.set(variable, 2);
    };

    [...dependencies.keys()].forEach(variable => {
        if (!state.has(variable)) visit(variable, [variable]);
    });

    return issues;
}

function getKeyframeIssues(css, options = {}) {
    const model = getModel(css);
    const project = options.project || null;
    const facts = collectStylesheetFacts(model);
    const issues = [];

    facts.keyframesUsed.forEach(name => {
        if (
            facts.keyframesDefined.has(name) ||
            project?.keyframesDefined.has(name)
        ) {
            return;
        }

        issues.push({
            type: "undefined-keyframes",
            severity: "warning",
            selector: name,
            title: "Animation uses undefined @keyframes",
            description: `An animation refers to "${name}" but no @keyframes ${name} rule was found${project ? " in this project" : ""}.`,
            suggestion: `Define @keyframes ${name}, or fix the animation name.`
        });
    });

    model.keyframesDefined.forEach((line, name) => {
        if (facts.keyframesUsed.has(name) || project?.keyframesUsed.has(name)) return;

        issues.push({
            type: "unused-keyframes",
            severity: "info",
            selector: name,
            title: "Unused @keyframes",
            description: `@keyframes ${name} (line ${line}) is never referenced by an animation${project ? " in this project" : ""}.`,
            suggestion: "Remove it if no JavaScript or other stylesheet uses it.",
            line
        });
    });

    return issues;
}

function getCSSImportantIssues(css) {
    const model = getModel(css);
    const issues = [];
    let importantTotal = 0;
    let declarationTotal = 0;

    model.rules.forEach(rule => {
        const important = rule.declarationList.filter(item => item.important);

        importantTotal += important.length;
        declarationTotal += rule.declarationList.length;

        if (important.length < 2) return;

        issues.push({
            type: "important-overuse",
            severity: "warning",
            selector: rule.selector,
            title: "Excessive !important usage",
            description: `This rule uses !important ${important.length} times (${important.map(item => item.property).join(", ")}). Consider reviewing the cascade and selector specificity.`,
            suggestion: "Raise selector specificity or reorder rules instead of forcing declarations.",
            line: rule.line
        });
    });

    if (importantTotal >= 5 && importantTotal / declarationTotal >= 0.1) {
        issues.push({
            type: "important-overuse",
            severity: "info",
            selector: "",
            title: "!important is used widely",
            description: `${importantTotal} of ${declarationTotal} declarations (${Math.round((importantTotal / declarationTotal) * 100)}%) use !important. Heavy use makes later overrides require even stronger !important rules.`,
            suggestion: "Introduce @layer or lower-specificity selectors so overrides don't need !important."
        });
    }

    return issues;
}

function countSelectorCombinators(selector) {
    const parsed = parseComplexSelector(selector);

    return Math.max(0, parsed.compounds.length - 1);
}

function getFragileCSSIssues(css) {
    const model = getModel(css);
    const issues = [];
    const seen = new Set();

    model.rules.forEach(rule => {
        rule.selectors.forEach(selector => {
            const specificity = calculateSelectorSpecificity(selector);
            const combinators = countSelectorCombinators(selector);

            if (specificity[0] >= 2) {
                const key = `multiple-ids:${selector}`;

                if (!seen.has(key)) {
                    seen.add(key);

                    issues.push({
                        type: "fragile-selector",
                        severity: "warning",
                        selector,
                        title: "Multiple ID selectors",
                        description: `This selector has ${specificity[0]} ID-level specificity. Consider using classes to make styles easier to override.`,
                        suggestion: "Replace the extra IDs with classes.",
                        line: rule.line
                    });
                }
            }

            if (combinators >= 4) {
                const key = `deep-selector:${selector}`;

                if (!seen.has(key)) {
                    seen.add(key);

                    issues.push({
                        type: "fragile-selector",
                        severity: "warning",
                        selector,
                        title: "Deeply nested selector",
                        description: `This selector uses ${combinators} combinators. Consider simplifying it to reduce styling dependencies.`,
                        suggestion: "Give the target element its own class instead of describing its whole ancestry.",
                        line: rule.line
                    });
                }
            }
        });
    });

    return issues;
}

function getUnknownPropertyIssues(model) {
    const issues = [];
    const seen = new Set();

    model.rules.forEach(rule => {
        rule.declarationList.forEach(declaration => {
            const property = declaration.property;

            if (
                property.startsWith("-") ||
                KNOWN_PROPERTIES.has(property)
            ) {
                return;
            }

            const suggestion = suggestProperty(property);

            if (!suggestion) return;

            const key = `${rule.selector}|${property}`;

            if (seen.has(key)) return;

            seen.add(key);

            issues.push({
                type: "unknown-property",
                severity: "warning",
                selector: rule.selector,
                title: "Unknown CSS property",
                description: `"${property}" is not a recognised CSS property, so browsers will ignore it. Did you mean "${suggestion}"?`,
                suggestion: `Rename it to "${suggestion}".`,
                line: declaration.line
            });
        });
    });

    return issues;
}

function getSpecificityInformation(model) {
    const usesWhere = model.rules.some(rule =>
        rule.selectors.some(selector => /:where\s*\(/i.test(selector))
    );

    if (!usesWhere) return [];

    return [{
        type: "specificity-information",
        severity: "info",
        selector: ":where()",
        title: ":where() contributes zero specificity",
        description: "Selectors inside :where() do not add specificity. This can make styles easier to override, even when the selector contains IDs or classes."
    }];
}

// Run all checks for a stylesheet.
// options.project (from createProjectContext) makes variable and @keyframes
// checks aware of other files.
function getCSSIssues(css, options = {}) {
    const model = getModel(css);
    const issues = [];

    issues.push(...getRepeatedSelectorIssues(model));
    issues.push(...getDuplicateDeclarationIssues(model));
    issues.push(...getEmptyRuleIssues(model));
    issues.push(...getShorthandOverrideIssues(model));

    const cascade = findCascadeConflicts(model);

    issues.push(...cascade.conflicts);

    if (cascade.truncated) {
        issues.push({
            type: "analysis-limit",
            severity: "info",
            selector: "",
            title: "Cascade analysis was limited",
            description: "This stylesheet is very large, so only part of the possible selector interactions were compared. Split it into smaller files for a complete analysis."
        });
    }

    issues.push(...getCSSVariableIssues(model, options));
    issues.push(...getKeyframeIssues(model, options));
    issues.push(...getCSSImportantIssues(model));
    issues.push(...getFragileCSSIssues(model));
    issues.push(...getUnknownPropertyIssues(model));
    issues.push(...getSpecificityInformation(model));
    issues.push(...model.diagnostics);

    model.warnings.forEach(warning => {
        issues.push({
            type: "syntax-warning",
            severity: "error",
            selector: "",
            title: "CSS syntax problem",
            description: warning,
            line: model.warningLines.get(warning)
        });
    });

    const severityOrder = { error: 0, warning: 1, info: 2 };

    return issues
        .map((issue, index) => ({ issue, index }))
        .sort((a, b) =>
            (severityOrder[a.issue.severity] - severityOrder[b.issue.severity]) ||
            ((a.issue.line ?? Infinity) - (b.issue.line ?? Infinity)) ||
            (a.index - b.index)
        )
        .map(item => item.issue);
}

// Exports
export {
    getSelectors,
    getDuplicateSelectors,
    getCSSWarnings,
    getCSSRules,
    getDeclarationConflicts,
    getCascadeConflicts,
    getCSSIssues,
    calculateSelectorSpecificity,
    compareSpecificity,
    getCSSVariableIssues,
    getCSSImportantIssues,
    getFragileCSSIssues,
    createProjectContext,
    parseStylesheet,
    parseComplexSelector,
    relateSelectors,
    selectorsCanMatchSameElement,
    removeComments,
    splitSelectors
};