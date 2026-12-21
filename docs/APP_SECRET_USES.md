# The app's own secret use sites (TASK-241, ADR-063)

CONSUMER-OWNED: platform-foundation ships this table empty. An app lists here each name it adds to
`APP_SECRET_USE_SITES` (`platform/kernel/app-secret-sites.ts`), in the form of
[secret-uses.md](secret-uses.md): the site, the file that reveals it, and what it sends where.
`__tests__/secret-uses.test.ts` reads both documents.

An app that replaces a platform file which reveals a platform site (its own auth provider, say)
lists that platform site here too, with its own files: its row replaces the platform's for this app
(TASK-241 round 2).

| Site | File | What it sends, where |
| ---- | ---- | -------------------- |
