#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type CassetteData, CassetteFormatError, parseCassette, validateCassette } from "./cassette.js";
import { diffCassettes, formatDiff, formatInspect, summarizeInteraction } from "./inspect.js";

const HELP = `agent-replay: record/replay for AI agent runs

Usage:
  agent-replay inspect <cassette> [--bodies] [--max-body <n>] [--json]
  agent-replay diff <a> <b> [--timing] [--ignore <path>]... [--json]
  agent-replay validate <cassette>...
  agent-replay --help | --version

inspect   List interactions (method/URL or tool, status, duration, model and tokens when present).
diff      Compare two cassettes interaction by interaction. Exit 1 when they differ.
          --timing compares timings too; --ignore skips a dot path, e.g. response.headers.date
validate  Check files against the cassette format. Exit 1 when any is invalid.

Exit codes: 0 ok/same, 1 differences or invalid cassette, 2 usage or read error.
`;

function version(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}

async function load(path: string): Promise<CassetteData> {
  return parseCassette(await readFile(path, "utf8"), path);
}

export async function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        bodies: { type: "boolean" },
        "max-body": { type: "string" },
        timing: { type: "boolean" },
        ignore: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    err(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    out(`${version()}\n`);
    return 0;
  }
  const [cmd, ...files] = positionals;
  if (values.help || !cmd) {
    out(HELP);
    return values.help ? 0 : 2;
  }
  try {
    switch (cmd) {
      case "inspect": {
        if (files.length !== 1) throw new UsageError("inspect takes exactly one cassette");
        const c = await load(files[0] as string);
        if (values.json) out(`${JSON.stringify({ name: c.name, version: c.version, meta: c.meta, interactions: c.interactions.map(summarizeInteraction) }, null, 2)}\n`);
        else {
          const maxBody = values["max-body"] !== undefined ? Number(values["max-body"]) : undefined;
          if (maxBody !== undefined && (!Number.isInteger(maxBody) || maxBody <= 0)) throw new UsageError("--max-body must be a positive integer");
          out(`${formatInspect(c, { bodies: values.bodies, maxBody })}\n`);
        }
        return 0;
      }
      case "diff": {
        if (files.length !== 2) throw new UsageError("diff takes exactly two cassettes");
        const [a, b] = await Promise.all([load(files[0] as string), load(files[1] as string)]);
        const d = diffCassettes(a, b, { includeTiming: values.timing, ignorePaths: values.ignore });
        out(values.json ? `${JSON.stringify(d, null, 2)}\n` : `${formatDiff(d, files[0] as string, files[1] as string)}\n`);
        return d.same ? 0 : 1;
      }
      case "validate": {
        if (!files.length) throw new UsageError("validate takes one or more cassettes");
        let bad = 0;
        for (const f of files) {
          let errors: string[];
          try {
            errors = validateCassette(JSON.parse(await readFile(f, "utf8")));
          } catch (e) {
            errors = [(e as Error).message];
          }
          if (errors.length) {
            bad++;
            out(`✗ ${f}\n${errors.map((x) => `  - ${x}`).join("\n")}\n`);
          } else out(`✓ ${f}\n`);
        }
        return bad ? 1 : 0;
      }
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      err(`${e.message}\n\n${HELP}`);
      return 2;
    }
    if (e instanceof CassetteFormatError) {
      err(`${e.message}\n`);
      return 1;
    }
    err(`agent-replay: ${(e as Error).message}\n`);
    return 2;
  }
}

class UsageError extends Error {}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
