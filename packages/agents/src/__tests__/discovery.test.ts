import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	LATEST_FABLE_MODEL,
	LATEST_HAIKU_MODEL,
	LATEST_OPUS_MODEL,
	LATEST_SONNET_MODEL,
} from "@better-ccflare/core";
import { AgentRegistry } from "../discovery";
import { WorkspacePersistence } from "../workspace-persistence";

/**
 * Hardening tests for AgentRegistry.loadAgentFromFile / findAgentByPrompt.
 * Agents are exercised through the public API by registering a temp
 * workspace (under os.tmpdir(), an allowed path per path-validator's
 * default allowlist) with a `.claude/agents` directory containing
 * hand-written fixture files.
 */
describe("AgentRegistry — model parsing and empty-prompt guard", () => {
	let tmpDir: string;
	let agentsDir: string;

	function writeAgent(fileName: string, frontmatter: string, body: string) {
		fs.writeFileSync(
			path.join(agentsDir, fileName),
			`---\n${frontmatter}\n---\n\n${body}`,
		);
	}

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bcf-discovery-test-"));
		agentsDir = path.join(tmpDir, ".claude", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function loadAgents(): Promise<
		Awaited<ReturnType<AgentRegistry["getAgents"]>>
	> {
		const registry = new AgentRegistry(
			undefined,
			// Never touch the real ~/.better-ccflare/workspaces.json from tests.
			new WorkspacePersistence({
				workspacesFile: path.join(tmpDir, "test-workspaces.json"),
			}),
		);
		await registry.registerWorkspace(tmpDir);
		return registry.getAgents();
	}

	async function findAgentById(id: string) {
		const agents = await loadAgents();
		const agent = agents.find((a) => a.id.endsWith(`:${id}`) || a.id === id);
		if (!agent) throw new Error(`Agent ${id} not found among loaded agents`);
		return agent;
	}

	describe("model shorthand aliases resolve to LATEST_* constants", () => {
		const cases: Array<{ shorthand: string; expected: string }> = [
			{ shorthand: "sonnet", expected: LATEST_SONNET_MODEL },
			{ shorthand: "opus", expected: LATEST_OPUS_MODEL },
			{ shorthand: "fable", expected: LATEST_FABLE_MODEL },
			{ shorthand: "haiku", expected: LATEST_HAIKU_MODEL },
		];

		for (const { shorthand, expected } of cases) {
			it(`model: ${shorthand} → ${expected}`, async () => {
				writeAgent(
					`agent-${shorthand}.md`,
					`name: Agent ${shorthand}\ndescription: test agent\nmodel: ${shorthand}`,
					"You are a test agent.",
				);
				const agent = await findAgentById(`agent-${shorthand}`);
				expect(agent.model).toBe(expected);
			});
		}
	});

	it("model: inherit → null", async () => {
		writeAgent(
			"agent-inherit.md",
			"name: Inherit Agent\ndescription: test agent\nmodel: inherit",
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-inherit");
		expect(agent.model).toBeNull();
	});

	it("missing model key → null", async () => {
		writeAgent(
			"agent-nomodel.md",
			"name: No Model Agent\ndescription: test agent",
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-nomodel");
		expect(agent.model).toBeNull();
	});

	it("full model ID is passed through unchanged", async () => {
		writeAgent(
			"agent-fullid.md",
			"name: Full ID Agent\ndescription: test agent\nmodel: claude-sonnet-4-5-20250929",
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-fullid");
		expect(agent.model).toBe("claude-sonnet-4-5-20250929");
	});

	it('quoted model: "sonnet" is dequoted before alias resolution', async () => {
		writeAgent(
			"agent-quoted.md",
			'name: Quoted Agent\ndescription: test agent\nmodel: "sonnet"',
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-quoted");
		expect(agent.model).toBe(LATEST_SONNET_MODEL);
	});

	it("single-quoted model value is also dequoted", async () => {
		writeAgent(
			"agent-single-quoted.md",
			"name: Single Quoted Agent\ndescription: test agent\nmodel: 'opus'",
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-single-quoted");
		expect(agent.model).toBe(LATEST_OPUS_MODEL);
	});

	// Files written on Windows (CRLF, sometimes a UTF-8 BOM) used to fail with
	// "missing required fields (name, description)": each frontmatter line kept
	// its trailing \r, so no `key: value` line matched.
	it("loads a CRLF agent file", async () => {
		fs.writeFileSync(
			path.join(agentsDir, "agent-crlf.md"),
			"---\r\nname: CRLF Agent\r\ndescription: written on Windows\r\nmodel: opus\r\n---\r\n\r\nYou are a test agent.\r\nSecond line.\r\n",
		);
		const agent = await findAgentById("agent-crlf");
		expect(agent.name).toBe("CRLF Agent");
		expect(agent.description).toBe("written on Windows");
		expect(agent.model).toBe(LATEST_OPUS_MODEL);
		expect(agent.systemPrompt).not.toContain("\r");
		expect(agent.systemPrompt).toContain("You are a test agent.\nSecond line.");
	});

	it("loads an agent file that starts with a UTF-8 BOM", async () => {
		fs.writeFileSync(
			path.join(agentsDir, "agent-bom.md"),
			"﻿---\r\nname: BOM Agent\r\ndescription: has a BOM\r\n---\r\n\r\nYou are a test agent.\r\n",
		);
		const agent = await findAgentById("agent-bom");
		expect(agent.name).toBe("BOM Agent");
		expect(agent.description).toBe("has a BOM");
	});

	it("invalid/garbage model value → null, no throw", async () => {
		writeAgent(
			"agent-garbage.md",
			"name: Garbage Agent\ndescription: test agent\nmodel: foo-bar",
			"You are a test agent.",
		);
		const agent = await findAgentById("agent-garbage");
		expect(agent.model).toBeNull();
	});

	describe("findAgentByPrompt", () => {
		it("never matches an agent with an empty system prompt body", async () => {
			writeAgent(
				"agent-empty-body.md",
				"name: Empty Body Agent\ndescription: test agent",
				"",
			);
			const registry = new AgentRegistry(
				undefined,
				// Never touch the real ~/.better-ccflare/workspaces.json from tests.
				new WorkspacePersistence({
					workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				}),
			);
			await registry.registerWorkspace(tmpDir);

			// Sanity: the agent was actually loaded.
			const agents = await registry.getAgents();
			const loaded = agents.find((a) => a.id.endsWith(":agent-empty-body"));
			expect(loaded).toBeDefined();
			expect(loaded?.systemPrompt).toBe("");

			// It must not match any prompt, including an empty one.
			expect(await registry.findAgentByPrompt("")).toBeUndefined();
			expect(
				await registry.findAgentByPrompt("Some arbitrary system prompt text"),
			).toBeUndefined();
		});

		it("matches a normal agent via containment", async () => {
			writeAgent(
				"agent-normal.md",
				"name: Normal Agent\ndescription: test agent",
				"You are a specialized code reviewer.",
			);
			const registry = new AgentRegistry(
				undefined,
				// Never touch the real ~/.better-ccflare/workspaces.json from tests.
				new WorkspacePersistence({
					workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				}),
			);
			await registry.registerWorkspace(tmpDir);

			const largerPrompt =
				"Some preamble.\n\nYou are a specialized code reviewer.\n\nMore trailing content.";
			const found = await registry.findAgentByPrompt(largerPrompt);
			expect(found).toBeDefined();
			expect(found?.id.endsWith(":agent-normal")).toBe(true);
		});
	});

	describe("updateAgent — model", () => {
		it("removes the model: key from frontmatter when reverting to inherit (model: null)", async () => {
			writeAgent(
				"agent-update-inherit.md",
				"name: Update Inherit Agent\ndescription: test agent\nmodel: claude-opus-4-8",
				"You are a test agent.",
			);
			const registry = new AgentRegistry(
				undefined,
				// Never touch the real ~/.better-ccflare/workspaces.json from tests.
				new WorkspacePersistence({
					workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				}),
			);
			await registry.registerWorkspace(tmpDir);
			const agent = (await registry.getAgents()).find((a) =>
				a.id.endsWith(":agent-update-inherit"),
			);
			if (!agent) throw new Error("fixture agent not found");

			const updated = await registry.updateAgent(agent.id, { model: null });

			expect(updated.model).toBeNull();
			const fileContent = fs.readFileSync(agent.filePath, "utf-8");
			expect(fileContent).not.toMatch(/^model:/m);
		});

		it("clears the DB agent preference when reverting to inherit", async () => {
			writeAgent(
				"agent-update-inherit-pref.md",
				"name: Update Inherit Pref Agent\ndescription: test agent\nmodel: claude-opus-4-8",
				"You are a test agent.",
			);
			const registry = new AgentRegistry(
				undefined,
				// Never touch the real ~/.better-ccflare/workspaces.json from tests.
				new WorkspacePersistence({
					workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				}),
			);
			await registry.registerWorkspace(tmpDir);
			const agent = (await registry.getAgents()).find((a) =>
				a.id.endsWith(":agent-update-inherit-pref"),
			);
			if (!agent) throw new Error("fixture agent not found");

			const deleteAgentPreference = mock(async () => true);
			await registry.updateAgent(
				agent.id,
				{ model: null },
				{ deleteAgentPreference },
			);

			expect(deleteAgentPreference).toHaveBeenCalledWith(agent.id);
		});

		it("still writes a concrete model value normally", async () => {
			writeAgent(
				"agent-update-concrete.md",
				"name: Update Concrete Agent\ndescription: test agent\nmodel: inherit",
				"You are a test agent.",
			);
			const registry = new AgentRegistry(
				undefined,
				// Never touch the real ~/.better-ccflare/workspaces.json from tests.
				new WorkspacePersistence({
					workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				}),
			);
			await registry.registerWorkspace(tmpDir);
			const agent = (await registry.getAgents()).find((a) =>
				a.id.endsWith(":agent-update-concrete"),
			);
			if (!agent) throw new Error("fixture agent not found");

			const updated = await registry.updateAgent(agent.id, {
				model: "claude-sonnet-5",
			});

			expect(updated.model).toBe("claude-sonnet-5");
			const fileContent = fs.readFileSync(agent.filePath, "utf-8");
			expect(fileContent).toMatch(/^model: claude-sonnet-5$/m);
		});

		// The edit path re-parses the file itself. Without the same CRLF/BOM
		// normalization as loading, no key parsed and the rewrite kept only the
		// updated keys (CRLF), or the frontmatter did not match at all (BOM).
		const windowsFiles: Array<{ label: string; content: string }> = [
			{
				label: "CRLF",
				content:
					"---\r\nname: CRLF Edit Agent\r\ndescription: written on Windows\r\nmodel: opus\r\n---\r\n\r\nYou are a test agent.\r\n",
			},
			{
				label: "BOM + CRLF",
				content:
					"\uFEFF---\r\nname: CRLF Edit Agent\r\ndescription: written on Windows\r\nmodel: opus\r\n---\r\n\r\nYou are a test agent.\r\n",
			},
		];

		for (const { label, content } of windowsFiles) {
			it(`keeps name and description when editing a ${label} agent file`, async () => {
				fs.writeFileSync(path.join(agentsDir, "agent-crlf-edit.md"), content);
				const registry = new AgentRegistry(
					undefined,
					// Never touch the real ~/.better-ccflare/workspaces.json from tests.
					new WorkspacePersistence({
						workspacesFile: path.join(tmpDir, "test-workspaces.json"),
					}),
				);
				await registry.registerWorkspace(tmpDir);
				const agent = (await registry.getAgents()).find((a) =>
					a.id.endsWith(":agent-crlf-edit"),
				);
				if (!agent) throw new Error("fixture agent not found");

				const updated = await registry.updateAgent(agent.id, {
					model: "claude-sonnet-5",
				});

				expect(updated.name).toBe("CRLF Edit Agent");
				expect(updated.description).toBe("written on Windows");
				expect(updated.model).toBe("claude-sonnet-5");
				expect(updated.systemPrompt).toBe("You are a test agent.");
				const fileContent = fs.readFileSync(agent.filePath, "utf-8");
				expect(fileContent).toMatch(/^name: CRLF Edit Agent$/m);
				expect(fileContent).toMatch(/^description: written on Windows$/m);
				expect(fileContent).toMatch(/^model: claude-sonnet-5$/m);
			});
		}
	});

	describe("symlink handling", () => {
		it("loads a symlinked agent file whose target is an allowed path", async () => {
			const target = path.join(tmpDir, "shared-agent.md");
			fs.writeFileSync(
				target,
				"---\nname: Symlinked Agent\ndescription: test agent\n---\n\nYou are a symlinked agent.",
			);
			fs.symlinkSync(target, path.join(agentsDir, "agent-symlink.md"));

			const agents = await loadAgents();
			const matches = agents.filter((a) => a.id.endsWith(":agent-symlink"));

			// The symlink is validated through its realpath (inside tmpdir,
			// which the default allowlist covers), so it is discovered.
			expect(matches).toHaveLength(1);
			expect(matches[0].name).toBe("Symlinked Agent");
		});

		it("loads both agents when their real paths differ", async () => {
			writeAgent(
				"agent-one.md",
				"name: Agent One\ndescription: test agent",
				"You are agent one.",
			);
			writeAgent(
				"agent-two.md",
				"name: Agent Two\ndescription: test agent",
				"You are agent two.",
			);

			const agents = await loadAgents();
			const matches = agents.filter(
				(a) => a.id.endsWith(":agent-one") || a.id.endsWith(":agent-two"),
			);

			expect(matches).toHaveLength(2);
		});
	});
});

/**
 * The global agents directory (`~/.claude/agents`) is outside every default
 * path-validator allowlist entry (better-ccflare config dir, process.cwd(),
 * tmpdir), so loading must explicitly allow it.
 *
 * `os.homedir()` ignores runtime `HOME` changes under Bun, so the registry
 * takes an injectable directory for tests. The fixture lives directly under
 * the real homedir — outside the config dir, cwd and tmpdir — which mirrors
 * the production layout where the global dir is not otherwise allowlisted.
 */
describe("AgentRegistry — global agents directory validation", () => {
	let scratchDir: string;
	let globalAgentsDir: string;

	beforeEach(() => {
		scratchDir = fs.mkdtempSync(
			path.join(os.homedir(), ".bcf-discovery-global-test-"),
		);
		globalAgentsDir = path.join(scratchDir, ".claude", "agents");
		fs.mkdirSync(globalAgentsDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(scratchDir, { recursive: true, force: true });
	});

	function makeRegistry(agentsDir: string = globalAgentsDir): AgentRegistry {
		return new AgentRegistry(
			undefined,
			new WorkspacePersistence({
				workspacesFile: path.join(scratchDir, "test-workspaces.json"),
				// Never migrate the developer's real ~/.ccflare workspaces.
				legacyWorkspacesFile: path.join(scratchDir, "legacy-workspaces.json"),
			}),
			agentsDir,
		);
	}

	it("loads a global agent even though its directory is outside cwd and tmpdir", async () => {
		fs.writeFileSync(
			path.join(globalAgentsDir, "global-agent.md"),
			"---\nname: Global Agent\ndescription: loaded from the global dir\n---\n\nYou are a global agent.",
		);

		const registry = makeRegistry();
		await registry.refresh();

		const agent = (await registry.getAgents()).find(
			(a) => a.id === "global-agent",
		);
		expect(agent).toBeDefined();
		expect(agent?.source).toBe("global");
		expect(agent?.name).toBe("Global Agent");
	});

	it("loads a symlinked agent file whose target is inside the global agents directory", async () => {
		// Target lives in a subdirectory so it is not enumerated directly;
		// only the symlink is, proving the link itself loads.
		const targetDir = path.join(globalAgentsDir, "shared");
		fs.mkdirSync(targetDir);
		fs.writeFileSync(
			path.join(targetDir, "real-agent.md"),
			"---\nname: Linked Agent\ndescription: symlinked\n---\n\nYou are linked.",
		);
		fs.symlinkSync(
			path.join(targetDir, "real-agent.md"),
			path.join(globalAgentsDir, "linked-agent.md"),
		);

		const registry = makeRegistry();
		await registry.refresh();

		const agent = (await registry.getAgents()).find(
			(a) => a.id === "linked-agent",
		);
		expect(agent).toBeDefined();
		expect(agent?.name).toBe("Linked Agent");
	});

	it("rejects a symlinked agent file whose target is outside the allowed directories", async () => {
		// scratchDir is outside the global agents dir and outside the default
		// allowlist (config dir, cwd, tmpdir).
		const target = path.join(scratchDir, "outside-agent.md");
		fs.writeFileSync(
			target,
			"---\nname: Escaping Agent\ndescription: symlinked outside\n---\n\nYou are escaping.",
		);
		fs.symlinkSync(target, path.join(globalAgentsDir, "linked-agent.md"));

		const registry = makeRegistry();
		await registry.refresh();

		expect(
			(await registry.getAgents()).find((a) => a.id === "linked-agent"),
		).toBeUndefined();
	});

	it("loads agents when the global agents directory is itself a symlink", async () => {
		// The real directory is outside the default allowlist; only the link
		// passed as the global dir could allow it, so the resolved realpath
		// must be what gets allowlisted.
		const realAgentsDir = path.join(scratchDir, "real-agents");
		fs.mkdirSync(realAgentsDir);
		fs.writeFileSync(
			path.join(realAgentsDir, "dir-linked-agent.md"),
			"---\nname: Dir Linked Agent\ndescription: reached via a linked dir\n---\n\nYou are dir-linked.",
		);
		const linkedGlobalDir = path.join(scratchDir, "linked-agents");
		fs.symlinkSync(realAgentsDir, linkedGlobalDir);

		const registry = makeRegistry(linkedGlobalDir);
		await registry.refresh();

		const agent = (await registry.getAgents()).find(
			(a) => a.id === "dir-linked-agent",
		);
		expect(agent).toBeDefined();
		expect(agent?.name).toBe("Dir Linked Agent");
	});

	it("loads a file symlink inside a symlinked global agents directory", async () => {
		const realAgentsDir = path.join(scratchDir, "real-agents");
		const sharedDir = path.join(realAgentsDir, "shared");
		fs.mkdirSync(sharedDir, { recursive: true });
		fs.writeFileSync(
			path.join(sharedDir, "real-agent.md"),
			"---\nname: Nested Linked Agent\ndescription: file link under a linked dir\n---\n\nYou are nested-linked.",
		);
		fs.symlinkSync(
			path.join(sharedDir, "real-agent.md"),
			path.join(realAgentsDir, "linked-agent.md"),
		);
		const linkedGlobalDir = path.join(scratchDir, "linked-agents");
		fs.symlinkSync(realAgentsDir, linkedGlobalDir);

		const registry = makeRegistry(linkedGlobalDir);
		await registry.refresh();

		const agent = (await registry.getAgents()).find(
			(a) => a.id === "linked-agent",
		);
		expect(agent).toBeDefined();
		expect(agent?.name).toBe("Nested Linked Agent");
	});

	it("still rejects a file symlink escaping a symlinked global agents directory", async () => {
		const realAgentsDir = path.join(scratchDir, "real-agents");
		fs.mkdirSync(realAgentsDir);
		const linkedGlobalDir = path.join(scratchDir, "linked-agents");
		fs.symlinkSync(realAgentsDir, linkedGlobalDir);

		const outsideTarget = path.join(scratchDir, "outside-agent.md");
		fs.writeFileSync(
			outsideTarget,
			"---\nname: Escaping Agent\ndescription: symlinked outside\n---\n\nYou are escaping.",
		);
		fs.symlinkSync(outsideTarget, path.join(realAgentsDir, "linked-agent.md"));

		const registry = makeRegistry(linkedGlobalDir);
		await registry.refresh();

		expect(
			(await registry.getAgents()).find((a) => a.id === "linked-agent"),
		).toBeUndefined();
	});
});

/**
 * Workspace paths come from the request system prompt (via
 * `extractAgentDirectories` in agent-interceptor.ts), i.e. remote
 * client-controlled input. `registerWorkspace` therefore keeps the default
 * allowlist instead of trusting the reported directory; this test documents
 * that deliberate rejection so a future change has to reconsider it.
 */
describe("AgentRegistry — workspace path trust boundary", () => {
	let outsideDir: string;

	beforeEach(() => {
		outsideDir = fs.mkdtempSync(
			path.join(os.homedir(), ".bcf-workspace-reject-test-"),
		);
	});

	afterEach(() => {
		fs.rmSync(outsideDir, { recursive: true, force: true });
	});

	it("rejects a client-reported workspace outside the default allowlist", async () => {
		const registry = new AgentRegistry(
			undefined,
			new WorkspacePersistence({
				workspacesFile: path.join(outsideDir, "test-workspaces.json"),
			}),
		);

		await expect(registry.registerWorkspace(outsideDir)).rejects.toThrow(
			/outside allowed directories/,
		);
		expect(registry.getWorkspaces()).toHaveLength(0);
	});
});

/**
 * When the 30s cache expires, concurrent requests must share a single disk
 * sweep rather than each starting their own full `loadAgents()`.
 */
describe("AgentRegistry — in-flight load de-duplication", () => {
	let tmpDir: string;
	let globalAgentsDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "bcf-discovery-inflight-test-"),
		);
		globalAgentsDir = path.join(tmpDir, "agents");
		fs.mkdirSync(globalAgentsDir, { recursive: true });
		fs.writeFileSync(
			path.join(globalAgentsDir, "inflight-agent.md"),
			"---\nname: Inflight Agent\ndescription: test agent\n---\n\nYou are an inflight agent.",
		);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("runs loadAgents once for concurrent getAgents calls on a cold cache", async () => {
		const registry = new AgentRegistry(
			undefined,
			new WorkspacePersistence({
				workspacesFile: path.join(tmpDir, "test-workspaces.json"),
				// Never migrate the developer's real ~/.ccflare workspaces.
				legacyWorkspacesFile: path.join(tmpDir, "legacy-workspaces.json"),
			}),
			globalAgentsDir,
		);
		// Settle initialization first so the concurrency under test is
		// purely the cache-expiry reload, not the one-time initialize race.
		await registry.initialize();

		let loadCalls = 0;
		const originalLoadAgents = registry.loadAgents.bind(registry);
		registry.loadAgents = async () => {
			loadCalls++;
			// Keep the first load in flight while the second call arrives.
			await new Promise((resolve) => setTimeout(resolve, 20));
			await originalLoadAgents();
		};

		const [first, second] = await Promise.all([
			registry.getAgents(),
			registry.getAgents(),
		]);

		expect(loadCalls).toBe(1);
		expect(first.map((a) => a.id)).toContain("inflight-agent");
		expect(second.map((a) => a.id)).toContain("inflight-agent");
	});
});
