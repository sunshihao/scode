#!/usr/bin/env node
import { CliError } from "./config.ts";
import { runCli } from "./main.ts";

async function main(): Promise<void> {
  try {
    const code = await runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`ccpri: ${error.message}\n`);
      process.stderr.write("Run `ccpri --help` for usage.\n");
      process.exitCode = 2;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ccpri: ${message}\n`);
    if (process.env.CCPRI_DEBUG === "1" && error instanceof Error && error.stack) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = 1;
  }
}

await main();
