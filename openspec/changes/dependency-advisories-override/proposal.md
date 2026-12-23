# Override es-toolkit, domutils and postcss-selector-parser to patched versions

client pulls es-toolkit (mermaid), landing pulls domutils and postcss-selector-parser, all with advisories published on 2026-12-22 (GHSA-mc5p-3gj7-h877, GHSA-42h4-gpjh-8xhf, GHSA-67xj-gfww-g738 and siblings). Overrides to 1.53.1, 4.1.0 and 6.1.6 keep check-security green without widening the baseline.
