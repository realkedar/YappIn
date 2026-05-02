# YappIn

YappIn is a small Chrome extension that watches the LinkedIn feed, sends visible post text to OpenAI, and injects a satirical rewritten version under the original post.

It is built as a Manifest V3 extension with:

- `content.js` for LinkedIn feed detection and DOM updates
- `background.js` for OpenAI API requests and response caching
- `manifest.json` for extension configuration

## What It Does

- Runs on `https://www.linkedin.com/*`
- Looks for LinkedIn feed post text blocks
- Avoids comments and unrelated UI as much as possible
- Sends post text to the OpenAI Responses API
- Inserts the rewritten version directly below the original post text
- Reapplies the generated rewrite if LinkedIn re-renders the post

The current default tone is a harsh, joke-heavy roast, controlled by the system prompt in `background.js`.

## Requirements

- Google Chrome or another Chromium browser that supports Chrome extensions
- An OpenAI API key

## Setup

1. Create a local env file from the example:

```powershell
Copy-Item .env.example .env
```

2. Open `.env` and set your API key:

```env
OPENAI_API_KEY='your_api_key_here'
```

3. If you want to change the tone or style of rewrites, edit `LLM_CONFIG.systemPrompt` in `background.js`.

4. If you want a different model, update `LLM_CONFIG.model` in `background.js`.

## How To Load The Extension

1. Open Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Select this project folder.

After loading, the extension will run on LinkedIn pages matched by the manifest.

## How To Use It

1. Open LinkedIn and go to the main feed.
2. Wait for feed posts to load.
3. The extension will detect supported post text blocks and add a rewritten version beneath them.

If a rewrite fails temporarily, the content script will retry automatically.

## Notes

- There is no build step. The extension runs directly from the files in this folder.
- The extension currently has permission to call `https://api.openai.com/*`.
- The API key is read from the local `.env` file packaged with the unpacked extension.
- Responses are cached in memory by the background service worker to avoid repeating identical requests during a session.
- The repo currently rewrites by adding a generated reply below the post text, not by replacing the original text in place.

## Files

- `manifest.json`: extension manifest and permissions
- `content.js`: LinkedIn DOM detection, mutation observer, and injected rewrite display
- `background.js`: OpenAI request handling, env loading, and cache logic
- `.env.example`: API key template

## Verification

After making changes:

1. Reload the unpacked extension in `chrome://extensions`.
2. Refresh LinkedIn.
3. Confirm that only feed post text is being processed.
4. Confirm that comments, messages, and unrelated LinkedIn UI are not rewritten.

## Limitations

- LinkedIn changes its DOM often, so selectors may need periodic updates.
- The extension depends on a valid OpenAI API key and working API access.
- Because this is a client-side extension, your key is present in the unpacked extension files on your machine.
