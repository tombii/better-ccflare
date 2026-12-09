import { describe, expect, it } from "bun:test";
import {
	redactCredentialString,
	redactCredentialsInPlace,
	redactCredentialsResponseText,
	redactCredentialsText,
} from "./redact-credentials";

describe("redactCredentialString", () => {
	const cases: Array<[string, string, string]> = [
		[
			"PEM",
			`-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA1234567890
abcdefghijklmnop
-----END RSA PRIVATE KEY-----`,
			"[REDACTED]",
		],
		[
			"JWT",
			"token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c here",
			"token [REDACTED] here",
		],
		[
			"Anthropic",
			"key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
			"key [REDACTED]",
		],
		[
			"OpenAI/generic",
			"key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
			"key [REDACTED]",
		],
		["Stripe live", "key rk_live_abcdefghij0123456789", "key [REDACTED]"],
		["Stripe test", "key rk_test_abcdefghij0123456789", "key [REDACTED]"],
		[
			"Stripe secret live",
			"key sk_live_abcdefghij0123456789",
			"key [REDACTED]",
		],
		[
			"Stripe secret test",
			"key sk_test_abcdefghij0123456789",
			"key [REDACTED]",
		],
		[
			"Google API key",
			"key AIzaSyA1234567890abcdefghijklmnopqrstuv",
			"key [REDACTED]",
		],
		["AWS key id", "key AKIAIOSFODNN7EXAMPLE", "key [REDACTED]"],
		[
			"GitHub token",
			"key ghp_1234567890abcdefghijABCDEFGHIJ",
			"key [REDACTED]",
		],
		[
			"GitHub fine-grained PAT",
			"key github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
			"key [REDACTED]",
		],
		["Slack token", "key xoxb-1234567890-abcdefghij", "key [REDACTED]"],
		["Hugging Face token", "key hf_abcdefghijklmnopqrstuvwx", "key [REDACTED]"],
		[
			"npm token",
			"key npm_abcdefghijklmnopqrstuvwxyz0123456789",
			"key [REDACTED]",
		],
		["GitLab token", "key glpat-abcdefghijklmnopqrst", "key [REDACTED]"],
		[
			"Bearer token",
			"Authorization: Bearer abcdefghijklmnop1234",
			"Authorization: Bearer [REDACTED]",
		],
	];

	for (const [family, input, expected] of cases) {
		it(`redacts ${family}`, () => {
			expect(redactCredentialString(input)).toBe(expected);
		});
	}

	it("returns the input unchanged when nothing matches", () => {
		const text = "ordinary text with no credentials";
		expect(redactCredentialString(text)).toBe(text);
	});

	it("delegates from redactCredentialsText", () => {
		const text = "Bearer abcdefghijklmnop1234";
		expect(redactCredentialsText(text)).toBe("Bearer [REDACTED]");
	});
});

describe("key-name redaction", () => {
	it("redacts credential-like keys nested in objects and arrays", () => {
		const body = {
			auth: {
				apiKey: "a",
				api_key: "b",
				access_token: "c",
				refreshToken: "d",
				client_secret: "e",
				password: "f",
				aws_secret_access_key: "g",
				private_key: "h",
				Authorization: "i",
				nested: { token: "j" },
			},
			accounts: [{ accessToken: "k" }, { apisecret: "l" }],
		};

		expect(redactCredentialsInPlace(body)).toBe(true);
		expect(body.auth).toEqual({
			apiKey: "[REDACTED]",
			api_key: "[REDACTED]",
			access_token: "[REDACTED]",
			refreshToken: "[REDACTED]",
			client_secret: "[REDACTED]",
			password: "[REDACTED]",
			aws_secret_access_key: "[REDACTED]",
			private_key: "[REDACTED]",
			Authorization: "[REDACTED]",
			nested: { token: "[REDACTED]" },
		});
		expect(body.accounts).toEqual([
			{ accessToken: "[REDACTED]" },
			{ apisecret: "[REDACTED]" },
		]);
	});

	it("leaves usage counters untouched", () => {
		const usage = {
			usage: {
				input_tokens: 5,
				output_tokens: 7,
				max_tokens: 100,
				cache_read_input_tokens: 2,
				total_tokens: 14,
			},
		};
		expect(redactCredentialsInPlace(usage)).toBe(false);
		expect(usage).toEqual({
			usage: {
				input_tokens: 5,
				output_tokens: 7,
				max_tokens: 100,
				cache_read_input_tokens: 2,
				total_tokens: 14,
			},
		});
	});

	it("redacts credential-shaped strings in non-sensitive keys", () => {
		const body = {
			message: "my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
		};
		expect(redactCredentialsInPlace(body)).toBe(true);
		expect(body.message).toBe("my key is [REDACTED]");
	});

	it("leaves numbers and booleans untouched, even on sensitive keys", () => {
		const body = { token: 42, password: true };
		expect(redactCredentialsInPlace(body)).toBe(false);
		expect(body).toEqual({ token: 42, password: true });
	});

	it("returns false once already redacted", () => {
		const body = {
			apiKey: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
		};
		expect(redactCredentialsInPlace(body)).toBe(true);
		expect(redactCredentialsInPlace(body)).toBe(false);
	});

	it("mutates the original object in place", () => {
		const body = { password: "hunter2" };
		const ref = body;
		redactCredentialsInPlace(body);
		expect(body).toBe(ref);
		expect(ref.password).toBe("[REDACTED]");
	});

	it("redacts credential-shaped strings inside arrays", () => {
		const body = {
			values: ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"],
		};
		expect(redactCredentialsInPlace(body)).toBe(true);
		expect(body.values).toEqual(["[REDACTED]"]);
	});
});

describe("negative cases", () => {
	it("does not touch ordinary prose", () => {
		const text =
			"sk-learn is a library; token counting and the secret to success";
		expect(redactCredentialString(text)).toBe(text);
		const body = {
			message: text,
			tokenization: "words",
			secretary: "person",
		};
		expect(redactCredentialsInPlace(body)).toBe(false);
	});

	it("does not throw on null, numbers, or booleans", () => {
		expect(redactCredentialsInPlace(null)).toBe(false);
		expect(redactCredentialsInPlace(42)).toBe(false);
		expect(redactCredentialsInPlace(true)).toBe(false);
	});

	it("does not hang on circular references", () => {
		const circular: Record<string, unknown> = { name: "loop" };
		circular.self = circular;
		expect(redactCredentialsInPlace(circular)).toBe(false);

		const withSecret: Record<string, unknown> = { password: "hunter2" };
		withSecret.self = withSecret;
		expect(redactCredentialsInPlace(withSecret)).toBe(true);
		expect(withSecret.password).toBe("[REDACTED]");
	});
});

describe("JSON safety", () => {
	it("keeps masked JSON parseable", () => {
		const body = {
			model: "claude",
			messages: [
				{
					role: "user",
					content:
						"key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 and Bearer abcdefghijklmnop1234",
				},
			],
			metadata: { auth: { api_key: "hunter2" } },
		};
		expect(redactCredentialsInPlace(body)).toBe(true);
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain('\\"');
		expect(() => JSON.parse(serialized)).not.toThrow();
		const parsed = JSON.parse(serialized) as typeof body;
		expect(parsed.metadata.auth.api_key).toBe("[REDACTED]");
		expect(parsed.messages[0].content).not.toContain("sk-ant-");
	});
});

describe("redactCredentialsResponseText", () => {
	it("masks named-key secrets in JSON response bodies", () => {
		const body = JSON.stringify({
			access_token: "opaque-value",
			password: "hunter2",
			usage: { input_tokens: 5, output_tokens: 7 },
		});
		const result = redactCredentialsResponseText(body);
		expect(result).not.toContain("opaque-value");
		expect(result).not.toContain("hunter2");
		expect(result).toContain('"input_tokens":5');
	});

	it("returns an unchanged JSON body byte-identically", () => {
		const body = '{ "usage" : { "input_tokens": 5 } }';
		expect(redactCredentialsResponseText(body)).toBe(body);
	});

	it("masks credentials split across SSE text deltas", () => {
		const first =
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sk-ant-"}}';
		const second =
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"api03-abcdefghijklmnopqrstuvwxyz0123456789"}}';
		const sse = `${first}\n${second}\n`;
		const result = redactCredentialsResponseText(sse);
		expect(result).not.toContain("sk-ant-");
		expect(result).not.toContain("api03-");
		const parts = result
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)) as { delta: { text: string } })
			.map((event) => event.delta.text);
		expect(parts.join("")).toBe("[REDACTED]");
	});

	it("redacts credentials in a truncated, unparseable SSE data line", () => {
		// The 256 KB capture cut can truncate the final event mid-JSON.
		const sse =
			'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n' +
			'data: {"type":"content_block_delta","delta":{"text":"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
		const result = redactCredentialsResponseText(sse);
		expect(result).toContain("[REDACTED]");
		expect(result).not.toContain(
			"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
		);
	});

	it("keeps tool-argument deltas out of the text stream's redistribution", () => {
		const first =
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sk-ant-"}}';
		const second =
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"api03-abcdefghijklmnopqrstuvwxyz0123456789"}}';
		const partialJson = '{"path":"src/app.ts","content":"hello"}';
		const tool = `data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(partialJson)}}}`;
		const result = redactCredentialsResponseText(
			`${first}\n${second}\n${tool}\n`,
		);
		const events = result
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map(
				(line) =>
					JSON.parse(line.slice(6)) as {
						delta: { text?: string; partial_json?: string };
					},
			);
		expect((events[0].delta.text ?? "") + (events[1].delta.text ?? "")).toBe(
			"[REDACTED]",
		);
		expect(events[2].delta.partial_json).toBe(partialJson);
	});

	it("parses data lines with surrounding whitespace", () => {
		const sse = `data:${" ".repeat(5000)}{"access_token":"opaque-value"}\n\n`;
		const result = redactCredentialsResponseText(sse);
		expect(result).not.toContain("opaque-value");
		expect(result).toContain("[REDACTED]");
	});

	it("masks named-key secrets in SSE data lines", () => {
		const sse = 'data: {"access_token":"opaque-value"}\n\n';
		const result = redactCredentialsResponseText(sse);
		expect(result).toContain("[REDACTED]");
		expect(result).not.toContain("opaque-value");
	});

	it("returns a credential-free SSE stream byte-identically", () => {
		const sse =
			'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\ndata: {"type":"content_block_delta","delta":{"text":"hello world"}}\n\ndata: [DONE]\n\n';
		expect(redactCredentialsResponseText(sse)).toBe(sse);
	});
});
