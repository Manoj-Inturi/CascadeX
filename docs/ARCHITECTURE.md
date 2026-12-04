# CascadeX — Architecture

## Overview

CascadeX is currently a client-side web application. The browser hosts the interface, editor behavior, CSS analysis, and local preferences. The current workflow does not require a backend API.

```mermaid
flowchart TD
    USER[Developer] --> HTML[HTML interface]
    HTML --> CSS[Stylesheet and themes]
    HTML --> APP[Application module]
    APP --> EDITOR[Editor features]
    APP --> ANALYZER[CSS analyzer module]
    ANALYZER --> REPORT[Structured issue results]
    REPORT --> APP
    APP --> UI[Results interface]
    APP <--> LOCAL[(Browser localStorage)]
```

## Modules

### `public/index.html`

Defines the application structure and the DOM elements used by the JavaScript application.

### `public/css/style.css`

Contains the visual system, responsive layout, theme styles, editor layout, syntax-token presentation, and results components.

### `public/js/app.js`

Coordinates browser interactions:

- Reads editor input.
- Updates character count and line numbers.
- Produces syntax-highlighted editor presentation.
- Handles CSS file selection.
- Calls the analyzer.
- Renders and filters findings.
- Manages theme preference and local history.
- Exports the analysis report.

### `public/js/analyzer.js`

Contains the whole analysis engine, in five layers:

1. **Text helpers**: length-preserving comment stripping (so line numbers stay correct), string and escape aware scanning.
2. **Selector engine**: specificity, a structured selector parser, and a relation test (`disjoint`, `same`, one-narrower, `possible`) that decides whether two selectors can hit the same element.
3. **Stylesheet parser**: rules, CSS nesting, conditional at-rules, `@layer` order, `@property`, `@keyframes`, with line numbers.
4. **Cascade engine**: compares declarations by importance, layer, specificity and source order and reports only the ones that lose unexpectedly.
5. **Lint checks**: duplicates, shorthand overrides, variables, keyframes, `!important`, fragile selectors, typos.

Each issue is a structured object: `type`, `severity`, `selector`, `title`, `description`, plus `line`, `suggestion` and, for fixable issues, `property`, `values`, `selectors` or `conflicts`. The UI uses these fields directly instead of parsing the description text. `createProjectContext()` collects variables and keyframes across files so ZIP scans can pass `{ project }` to `getCSSIssues()`.

### `public/js/zip-workspace.js`

Reads every `.css` file in an uploaded ZIP, builds the project-wide context, analyzes each file, and generates a fixed ZIP from the declarations the user chooses to keep.

## Analysis flow

```mermaid
sequenceDiagram
    actor Developer
    participant Editor as CSS Editor
    participant App as app.js
    participant Engine as analyzer.js
    participant Results as Results UI

    Developer->>Editor: Paste or upload CSS
    Editor->>App: Input changes
    Developer->>App: Select Analyze
    App->>Engine: Pass CSS source
    Engine->>Engine: Parse rules, nesting and layers
    Engine->>Engine: Run cascade engine and lint checks
    Engine-->>App: Return structured issues
    App->>Results: Render summary and issue cards
    Developer->>Results: Search, filter, sort, expand
```

## State and persistence

The application uses in-memory JavaScript state while the page is open. Browser `localStorage` is used for the theme preference and recent analysis history.

This is browser-local persistence. It is not cloud synchronization and is not shared across devices.

## Hosting

The live application is hosted on Vercel:

- Production URL: https://cascadex-tawny.vercel.app/
- Repository: https://github.com/Manoj-Inturi/CascadeX

The current app is static. Vercel serves the frontend files; no backend service is required for the documented analysis flow.

## Design constraints

- Keep the current implementation lightweight.
- Prefer browser-native APIs.
- Keep analysis separate from UI rendering.
- Return structured findings from the analyzer.
- Do not describe heuristic results as guaranteed browser cascade outcomes.