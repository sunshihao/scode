import assert from "node:assert/strict";
import test from "node:test";
import {
  CliError,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TURNS,
  parseCli,
} from "../src/config.ts";
import { DEFAULT_MODEL } from "../src/models.ts";

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = parseCli(args, env, "/tmp/work");
  assert.equal(result.action, "run");
  if (result.action !== "run") throw new Error("expected run");
  return result;
}

test("parseCli resolves defaults, env precedence and CLI precedence", () => {
  const defaults = run([]);
  assert.equal(defaults.prompt, undefined);
  assert.equal(defaults.config.model, DEFAULT_MODEL);
  assert.equal(defaults.config.permissionMode, "default");
  assert.equal(defaults.config.maxTurns, DEFAULT_MAX_TURNS);
  assert.equal(defaults.config.maxTokens, DEFAULT_MAX_TOKENS);
  assert.equal(defaults.config.autoCompact, true);
  assert.equal(defaults.config.promptCaching, true);
  assert.equal(defaults.config.outputFormat, "text");
  assert.equal(defaults.config.cwd, "/tmp/work");

  const fromEnv = run([], {
    ANTHROPIC_MODEL: "env-model",
    CCPRI_MODEL: "ccpri-model",
    CCPRI_PERMISSION_MODE: "acceptEdits",
    CCPRI_ALLOWED_TOOLS: "Read,Bash(git status:*)",
    CCPRI_DISALLOWED_TOOLS: "Bash(rm:*)",
    CCPRI_MAX_TOKENS: "4096",
    CCPRI_MAX_TURNS: "7",
    CCPRI_CONTEXT_WINDOW: "50000",
    CCPRI_AUTO_COMPACT: "false",
    CCPRI_OUTPUT_FORMAT: "json",
    CCPRI_CONFIG_DIR: "/tmp/envcfg",
    ANTHROPIC_API_KEY: "env-key",
  });
  assert.equal(fromEnv.config.model, "ccpri-model");
  assert.equal(fromEnv.config.permissionMode, "acceptEdits");
  assert.deepEqual(fromEnv.config.allowRules, ["Read", "Bash(git status:*)"]);
  assert.deepEqual(fromEnv.config.denyRules, ["Bash(rm:*)"]);
  assert.equal(fromEnv.config.maxTokens, 4096);
  assert.equal(fromEnv.config.maxTurns, 7);
  assert.equal(fromEnv.config.contextWindow, 50000);
  assert.equal(fromEnv.config.autoCompact, false);
  assert.equal(fromEnv.config.outputFormat, "json");
  assert.equal(fromEnv.config.configDir, "/tmp/envcfg");
  // ANTHROPIC_API_KEY is left to the SDK; only CCPRI_* is put in clientOptions.
  assert.equal(fromEnv.config.clientOptions.apiKey, undefined);

  const overridden = run(
    [
      "-p",
      "hello",
      "--model",
      "cli-model",
      "--permission-mode",
      "plan",
      "--allowedTools",
      "Read, Glob",
      "--allowed-tools",
      "Edit(src/**)",
      "--max-turns",
      "0",
      "--max-tokens",
      "1234",
      "--context-window",
      "8000",
      "--no-auto-compact",
      "--output-format",
      "json",
      "--verbose",
      "--system-prompt",
      "custom",
      "--append-system-prompt",
      "extra",
      "--config-dir",
      "/tmp/cli-cfg",
    ],
    {
      CCPRI_MODEL: "env-model",
      CCPRI_PERMISSION_MODE: "acceptEdits",
      CCPRI_AUTO_COMPACT: "true",
    },
  );
  assert.equal(overridden.prompt, "hello");
  assert.equal(overridden.config.model, "cli-model");
  assert.equal(overridden.config.permissionMode, "plan");
  assert.deepEqual(overridden.config.allowRules, ["Read", "Glob", "Edit(src/**)"]);
  assert.equal(overridden.config.maxTurns, undefined);
  assert.equal(overridden.config.maxTokens, 1234);
  assert.equal(overridden.config.contextWindow, 8000);
  assert.equal(overridden.config.autoCompact, false);
  assert.equal(overridden.config.promptCaching, true);
  assert.equal(overridden.config.outputFormat, "json");
  assert.equal(overridden.config.verbose, true);
  assert.equal(overridden.config.customSystemPrompt, "custom");
  assert.equal(overridden.config.appendSystemPrompt, "extra");
  assert.equal(overridden.config.configDir, "/tmp/cli-cfg");
});

test("parseCli handles positional prompts, disable flags, resume and client options", () => {
  const positional = run(["explain", "this", "repo"]);
  assert.equal(positional.prompt, "explain this repo");

  const combined = run(["-p", "question", "with", "detail"]);
  assert.equal(combined.prompt, "question with detail");

  const dangerous = run(["--dangerously-skip-permissions"], {
    CCPRI_PERMISSION_MODE: "plan",
  });
  assert.equal(dangerous.config.permissionMode, "bypassPermissions");

  const latest = run(["--continue"]);
  assert.deepEqual(latest.config.resume, { mode: "latest" });
  const byId = run(["--resume", "abc-123"]);
  assert.deepEqual(byId.config.resume, { mode: "id", id: "abc-123" });

  const client = run([], {
    CCPRI_API_KEY: "k",
    CCPRI_AUTH_TOKEN: "t",
    CCPRI_BASE_URL: "http://localhost:1234",
  });
  assert.equal(client.config.clientOptions.apiKey, "k");
  assert.equal(client.config.clientOptions.authToken, "t");
  assert.equal(client.config.clientOptions.baseURL, "http://localhost:1234");

  assert.equal(parseCli(["CCPRI"], {}, "/tmp").action, "run");
  assert.equal(
    parseCli(["--no-prompt-cache", "--no-auto-compact"], {}, "/tmp").action,
    "run",
  );
  const noCache = parseCli(["--no-prompt-cache"], {}, "/tmp");
  assert.equal(noCache.action === "run" && noCache.config.promptCaching, false);
  assert.deepEqual(parseCli(["--help"], {}, "/tmp"), { action: "help" });
  assert.deepEqual(parseCli(["-h"], {}, "/tmp"), { action: "help" });
  assert.deepEqual(parseCli(["--version"], {}, "/tmp"), { action: "version" });
  assert.deepEqual(parseCli(["-v"], {}, "/tmp"), { action: "version" });
});

test("parseCli rejects invalid modes, rules, numbers, formats and conflicting resume flags", () => {
  assert.throws(() => parseCli(["--permission-mode", "nope"], {}, "/tmp"), CliError);
  assert.throws(() => parseCli([], { CCPRI_PERMISSION_MODE: "nope" }, "/tmp"), CliError);
  assert.throws(() => parseCli(["--allowedTools", "Bash("], {}, "/tmp"), /Invalid allow rule/);
  assert.throws(() => parseCli(["--disallowedTools", "1bad"], {}, "/tmp"), /Invalid deny rule/);
  assert.throws(() => parseCli(["--max-turns=-1"], {}, "/tmp"), /non-negative integer/);
  assert.throws(() => parseCli(["--max-turns", "abc"], {}, "/tmp"), /non-negative integer/);
  assert.throws(() => parseCli(["--max-tokens", "0"], {}, "/tmp"), /must be >= 1/);
  assert.throws(() => parseCli(["--max-tokens", "200000"], {}, "/tmp"), /<= 128000/);
  assert.throws(() => parseCli(["--context-window", "10"], {}, "/tmp"), /must be >= 1000/);
  assert.throws(() => parseCli(["--output-format", "yaml"], {}, "/tmp"), /Invalid output format/);
  assert.throws(
    () => parseCli(["--continue", "--resume", "abc"], {}, "/tmp"),
    /Cannot use --resume and --continue together/,
  );
  assert.throws(() => parseCli(["--unknown-flag"], {}, "/tmp"), CliError);
  assert.throws(() => parseCli(["--model"], {}, "/tmp"), CliError);
});
