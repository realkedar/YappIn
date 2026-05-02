# AGENTS.md

This repo is a small Chrome extension that rewrites LinkedIn feed post text into satirical content.

## Project shape
- `manifest.json`: Chrome extension config
- `content.js`: DOM selection, mutation observing, and text rewriting logic

## Rules
- Keep changes small and focused.
- Prefer editing existing files over adding new ones.
- Preserve Chrome Extension Manifest V3 compatibility.
- Only target LinkedIn feed post content. Avoid comments, messages, and unrelated UI.
- Do not add network calls, analytics, or new dependencies unless explicitly requested.
- Keep selectors and DOM logic defensive since LinkedIn markup changes often.
- Preserve readability over cleverness.

## Verification
- Reload the unpacked extension in Chrome after changes.
- Test on the LinkedIn feed and confirm only intended post text is rewritten.
