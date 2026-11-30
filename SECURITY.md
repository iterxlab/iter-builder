# Security Policy

iterb downloads and executes toolchains defined by board package indexes. Every archive is verified against the
checksum published in its index before it is unpacked; paths escaping the target directory and unexpected links are
refused.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through any of the following channels (aligned with the `iterxlab` organization policy):

1. **GitHub Private Vulnerability Reporting** (preferred): open the repository's **Security → Advisories → Report a vulnerability** page.
2. **Security email**: send details and, if possible, a minimal reproduction to **security@iterx.ai**.
3. **Web contact**: submit a report via **https://www.iterx.ai/contact**.

We aim to acknowledge reports within 3 working days and coordinate a fix and disclosure timeline with you.

## Supported Versions

Security fixes are provided for the latest published `@iterx/builder` minor release.
