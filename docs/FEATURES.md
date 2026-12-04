# CascadeX — Feature Reference

This document describes the features in the current browser-based application. It distinguishes implemented behavior from future ideas.

## 1. CSS editor

| Feature | Description | Status |
|---|---|---|
| CSS text input | Paste or type stylesheet source | Implemented |
| Line numbers | Displays line numbers beside the editor | Implemented |
| Syntax highlighting | Highlights common CSS tokens while editing | Implemented |
| Fixed editor area | Keeps long input inside a bounded editor | Implemented |
| Vertical scrolling | Scrolls through long stylesheets | Implemented |
| Horizontal scrolling | Supports long lines without wrapping the source | Implemented |
| Character count | Displays the current input length | Implemented |
| CSS file upload | Loads a `.css` file into the editor | Implemented |
| Clear action | Clears editor content | Implemented |

## 2. Static analysis

| Check | Description | Status |
|---|---|---|
| Cascade engine | Ranks declarations by `!important`, `@layer` order, specificity and source order | Implemented |
| Selector overlap | Structural test for whether two selectors can match the same element | Implemented |
| Cascade conflicts | Reports declarations that lose: later rule ignored, conditional (`@media`) rule overridden, state style overridden, `!important` deciding the result | Implemented |
| Repeated selectors | Finds the same selector (whitespace-normalized) in several rules of one context | Implemented |
| Repeated declarations | Detects repeated properties in a rule; ignores deliberate vendor and modern-value fallbacks | Implemented |
| Shorthand overrides | Detects a shorthand that resets an earlier longhand in the same rule | Implemented |
| Specificity calculation | Handles escapes, Unicode names, `:is`, `:not`, `:has`, `:where`, `:nth-child(of)`, `:host`, `::slotted` | Implemented |
| CSS nesting | Resolves `&` and nested rules and nested conditional at-rules | Implemented |
| `!important` overuse | Per-rule and stylesheet-wide | Implemented |
| Custom properties | Undefined, unused, circular references, `@property`; project-wide in ZIP scans | Implemented |
| `@keyframes` | Undefined and unused animation names | Implemented |
| Unknown properties | Typos with a suggested property | Implemented |
| Empty rules | Rules with no declarations and no nested rules | Implemented |
| Syntax errors | Unclosed or stray braces, unterminated comments, missing semicolons, invalid selectors | Implemented |
| Fragile selectors | Flags multiple ID selectors and deeply nested selectors | Implemented |
| Source lines and suggestions | Each issue reports its line and a suggested fix | Implemented |

### Interpretation notes

- The analyzer reads CSS only, not your HTML. Findings between selectors that merely might co-occur are limited to simple selectors sharing a class or attribute and are shown as information.
- Variable and `@keyframes` checks see the CSS supplied (all files in a ZIP scan), not JavaScript.
- Static checks do not replace browser developer tools.

## 3. Results workspace

| Feature | Description | Status |
|---|---|---|
| Severity summary | Displays error, warning, and information counts | Implemented |
| Severity filters | Filters findings by category | Implemented |
| Search | Searches issue title, selector, and explanation | Implemented |
| Sorting | Sorts findings by supported fields | Implemented |
| Expandable details | Reveals additional issue explanation | Implemented |
| Empty state | Explains when no results match the current filter | Implemented |
| Report export | Exports the analysis report | Implemented |

The information category is available in the interface; the analyzer may return zero information-level findings for a given stylesheet.

## 4. Workspace and preferences

| Feature | Description | Status |
|---|---|---|
| Light theme | Default light appearance | Implemented |
| Dark theme | Alternative dark appearance | Implemented |
| Theme persistence | Saves the selected theme in browser local storage | Implemented |
| Analysis history | Stores recent analyses in browser local storage | Implemented |
| Clear history | Removes locally stored analysis history | Implemented |
| Responsive layout | Adapts the workspace to smaller screens | Implemented |

## 5. Planned capabilities

These are not represented as completed features:

- Inline editor diagnostics and navigation to the source line (line numbers are already shown on each finding).
- More complete CSS parsing and broader syntax coverage.
- HTML and stylesheet relationship mapping.
- HTML-aware analysis for ZIP projects (CSS files are already scanned together).
- Reviewable fix suggestions with before-and-after comparison.
- Corrected project export.
- Analysis comparison across runs.