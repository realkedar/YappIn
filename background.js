const DEBUG_PREFIX = '[LinkedIn Feed Text Rewriter]';
const OPENAI_API_URL = 'https://api.openai.com/v1/responses';
const MAX_CACHE_ENTRIES = 100;
const ENV_FILE_URL = chrome.runtime.getURL('.env');

const LLM_CONFIG = {
	apiKey: '',
	// Insert your system prompt here. Template literals make multi-line prompts easy.
	systemPrompt: `Convert the following LinkedIn post into a brutally savage, hilarious roast.
Guidelines:
Be direct, insulting, and not subtle at all
Call out the cringe, ego, and clichés
Compress everything into sharp, punchy lines
Make it feel like a ruthless one-liner or stand-up joke
Use slang and short forms to make it feel like gen z humou`,
	// Change this if you want a different OpenAI model.
	model: 'gpt-5-mini',
	maxInputChars: 6000,
	// maxOutputTokens: 1200,
	reasoningEffort: 'low',
};

const rewriteCache = new Map();
const inFlightRequests = new Map();
let envLoadPromise = null;

function normalizePostText(postText) {
	return typeof postText === 'string' ? postText.trim() : '';
}

function parseEnvFile(envText) {
	const entries = {};

	for (const rawLine of envText.split(/\r?\n/)) {
		const line = rawLine.trim();

		if (!line || line.startsWith('#')) {
			continue;
		}

		const separatorIndex = line.indexOf('=');

		if (separatorIndex <= 0) {
			continue;
		}

		const key = line.slice(0, separatorIndex).trim();
		let value = line.slice(separatorIndex + 1).trim();

		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}

		entries[key] = value;
	}

	return entries;
}

async function loadEnvConfig() {
	if (!envLoadPromise) {
		envLoadPromise = fetch(ENV_FILE_URL, { cache: 'no-store' })
			.then(async (response) => {
				if (!response.ok) {
					throw new Error(`Failed to load .env file: ${response.status} ${response.statusText}`);
				}

				const env = parseEnvFile(await response.text());
				LLM_CONFIG.apiKey = normalizePostText(env.OPENAI_API_KEY || '');
			})
			.catch((error) => {
				envLoadPromise = null;
				throw error;
			});
	}

	return envLoadPromise;
}

function validateConfig() {
	if (!LLM_CONFIG.apiKey || LLM_CONFIG.apiKey === 'PASTE_OPENAI_API_KEY_HERE') {
		throw new Error('Missing OpenAI API key in .env.');
	}

	if (
		!LLM_CONFIG.systemPrompt ||
		LLM_CONFIG.systemPrompt === 'PASTE_YOUR_SYSTEM_PROMPT_HERE'
	) {
		throw new Error('Missing system prompt in background.js.');
	}
}

function buildUserInput(postText) {
	return [
		'Rewrite the following LinkedIn post text according to the system instructions.',
		'Return only the rewritten post text.',
		'',
		'Original post text:',
		'"""',
		postText,
		'"""',
	].join('\n');
}

function extractOutputText(responseData) {
	const result = {
		text: '',
		refusal: '',
		outputTypes: [],
		status: responseData?.status || 'unknown',
		incompleteReason: responseData?.incomplete_details?.reason || '',
	};

	if (!responseData || !Array.isArray(responseData.output)) {
		return result;
	}

	const outputParts = [];
	const refusalParts = [];

	for (const item of responseData.output) {
		if (!item || !item.type) {
			continue;
		}

		result.outputTypes.push(item.type);

		if (item.type !== 'message' || !Array.isArray(item.content)) {
			continue;
		}

		for (const contentItem of item.content) {
			if (!contentItem || !contentItem.type) {
				continue;
			}

			result.outputTypes.push(`message:${contentItem.type}`);

			if (
				(contentItem.type === 'output_text' || contentItem.type === 'text') &&
				typeof contentItem.text === 'string' &&
				contentItem.text.trim()
			) {
				outputParts.push(contentItem.text.trim());
			}

			if (
				contentItem.type === 'refusal' &&
				typeof contentItem.refusal === 'string' &&
				contentItem.refusal.trim()
			) {
				refusalParts.push(contentItem.refusal.trim());
			}
		}
	}

	result.text = outputParts.join('\n').trim();
	result.refusal = refusalParts.join('\n').trim();
	return result;
}

function cacheRewrite(cacheKey, rewrittenText) {
	if (rewriteCache.size >= MAX_CACHE_ENTRIES) {
		const oldestKey = rewriteCache.keys().next().value;

		if (oldestKey) {
			rewriteCache.delete(oldestKey);
		}
	}

	rewriteCache.set(cacheKey, rewrittenText);
}

async function fetchRewriteFromOpenAI(postText) {
	await loadEnvConfig();
	validateConfig();

	const truncatedText = postText.slice(0, LLM_CONFIG.maxInputChars);
	console.info(`${DEBUG_PREFIX} sending OpenAI request.`, {
		model: LLM_CONFIG.model,
		inputChars: truncatedText.length,
	});
	const response = await fetch(OPENAI_API_URL, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${LLM_CONFIG.apiKey}`,
		},
		body: JSON.stringify({
			model: LLM_CONFIG.model,
			instructions: LLM_CONFIG.systemPrompt,
			reasoning: {
				effort: LLM_CONFIG.reasoningEffort,
			},
			text: {
				format: {
					type: 'text',
				},
			},
			input: [
				{
					role: 'user',
					content: [
						{
							type: 'input_text',
							text: buildUserInput(truncatedText),
						},
					],
				},
			],
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(
			`OpenAI request failed with ${response.status} ${response.statusText}: ${errorText}`,
		);
	}

	const responseData = await response.json();
	console.log(responseData);
	const result = extractOutputText(responseData);

	console.info(`${DEBUG_PREFIX} OpenAI response summary.`, {
		status: result.status,
		outputTypes: result.outputTypes,
		incompleteReason: result.incompleteReason || null,
		hasText: Boolean(result.text),
		hasRefusal: Boolean(result.refusal),
	});

	if (result.refusal) {
		throw new Error(`Model refused the rewrite: ${result.refusal}`);
	}

	if (!result.text) {
		throw new Error(
			`OpenAI response did not include rewritten text. Status=${result.status}; outputTypes=${
				result.outputTypes.join(', ') || 'none'
			}${result.incompleteReason ? `; reason=${result.incompleteReason}` : ''}`,
		);
	}

	return result.text;
}

function getRewrite(postText) {
	const cacheKey = normalizePostText(postText);

	if (!cacheKey) {
		throw new Error('Cannot rewrite empty post text.');
	}

	if (rewriteCache.has(cacheKey)) {
		return Promise.resolve(rewriteCache.get(cacheKey));
	}

	if (inFlightRequests.has(cacheKey)) {
		return inFlightRequests.get(cacheKey);
	}

	const requestPromise = fetchRewriteFromOpenAI(cacheKey)
		.then((rewrittenText) => {
			cacheRewrite(cacheKey, rewrittenText);
			return rewrittenText;
		})
		.finally(() => {
			inFlightRequests.delete(cacheKey);
		});

	inFlightRequests.set(cacheKey, requestPromise);
	return requestPromise;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (message?.type === 'pingLinkedInRewriter') {
		sendResponse({
			ok: true,
			serviceWorker: true,
		});
		return false;
	}

	if (!message || message.type !== 'rewriteLinkedInPostText') {
		return false;
	}

	const originalText = normalizePostText(message.payload?.text);

	console.info(`${DEBUG_PREFIX} received rewrite request.`, {
		inputChars: originalText.length,
		sender: sender?.url || sender?.origin || 'unknown',
	});

	getRewrite(originalText)
		.then((rewrittenText) => {
			sendResponse({
				ok: true,
				text: rewrittenText,
			});
		})
		.catch((error) => {
			console.error(`${DEBUG_PREFIX} rewrite request failed.`, {
				error,
				sender,
			});
			sendResponse({
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			});
		});

	return true;
});

console.info(`${DEBUG_PREFIX} background service worker loaded.`);
void loadEnvConfig().then(
	() => {
		console.info(`${DEBUG_PREFIX} loaded API key from .env.`);
	},
	(error) => {
		console.warn(`${DEBUG_PREFIX} failed to preload .env configuration.`, error);
	},
);
