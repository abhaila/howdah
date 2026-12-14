# howdah

Runs graphs of agent work (write documents, do research, write code, review code) on the
`claude` and `codex` CLIs you already have, on their own logins.

```bash
bunx howdah setup
bunx howdah doctor
```

This package is a launcher with no dependencies. On first use it downloads the `howdah` binary
for your platform (macOS arm64 or x64, Linux x64) from the GitHub release of the same version,
checks the download against the sha256 published in this package, and runs it. Nothing runs at
install time.

Homebrew installs the same binary: `brew install abhaila/howdah/howdah`.

Source, documentation and issues: https://github.com/abhaila/howdah
