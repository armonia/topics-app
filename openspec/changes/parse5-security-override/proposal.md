# Override parse5 to a patched version

client and landing pull parse5 7.x transitively (hast). The advisory GHSA-wp8c-jm64-5g84 is fixed only in 8.1.1, so both package.json files override it. Keeps check-security green without widening the baseline.
