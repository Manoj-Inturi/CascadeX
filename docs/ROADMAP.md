# CascadeX — Roadmap

This roadmap separates the completed baseline from future development. Items marked planned are not available in the current live application unless subsequently implemented.

## Completed — UI and editor foundation

- [x] Browser-based CSS workspace.
- [x] Light and dark themes.
- [x] CSS input and file upload.
- [x] Line numbers.
- [x] Fixed-height editor with vertical and horizontal scrolling.
- [x] CSS syntax highlighting.
- [x] Analysis results summary and severity filters.
- [x] Search and sorting for results.
- [x] Expandable issue details.
- [x] Local analysis history.
- [x] Report export.
- [x] Static CSS analysis checks.
- [x] Cascade engine with `!important`, `@layer`, specificity and source-order priority.
- [x] CSS nesting, `@layer`, `@property` and `@keyframes` support.
- [x] Source line numbers and suggested fixes on every finding.
- [x] Project-wide variable and keyframe checks for ZIP scans.

## Next — Editor diagnostics

- [x] Report the source line of each finding.
- [ ] Highlight the affected line and token in the editor.
- [ ] Navigate from an issue to its source location in the editor.
- [ ] Improve keyboard navigation and editor accessibility.
- [ ] Add test fixtures for valid and invalid CSS examples.

## Next — Analyzer reliability

- [ ] Expand parsing coverage for remaining modern CSS syntax (`@scope` proximity, `@container` style queries).
- [x] Nested rule and nested at-rule handling.
- [ ] Add regression tests for selectors, declarations, variables, and cascade cases.
- [x] Reduce duplicate or misleading findings (selector overlap test, fallback detection).
- [x] Distinguish definite problems (warning) from possible collisions (information).
- [x] Benchmark analysis with larger stylesheets (about 5,000 rules in roughly 1.6 s).

## Future — Full project analysis

- [x] Accept a website project ZIP and scan its CSS files together.
- [ ] Validate archive contents more strictly.
- [ ] Identify HTML and CSS files.
- [ ] Map linked stylesheets to HTML documents.
- [ ] Analyze stylesheets across the project.
- [ ] Show findings grouped by file and source location.

## Future — CSS fix assistant

- [ ] Explain why a finding matters.
- [ ] Suggest a possible correction.
- [ ] Show before-and-after code.
- [ ] Let users accept or reject each proposed change.
- [ ] Preserve original project files.
- [ ] Generate a downloadable corrected project ZIP.

## Future — Project workflow

- [ ] Save named projects.
- [ ] Compare analysis runs.
- [ ] Export detailed reports.
- [ ] Improve accessibility and keyboard support.
- [ ] Add automated quality checks to the repository.

## Release principle

A roadmap item should only be marked complete after implementation, browser testing, and documentation updates. Static analysis findings should be validated against representative CSS examples before being presented as reliable checks.