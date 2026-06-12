import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { auditJson, type AuditOptions, type AuditResult } from "./audit";
import { getDefaultSelectionDirectory, selectJsonFile } from "./fileSelector";
import { formatPrettyResult } from "./prettyDiff";

type ResolvedCliInput = {
  firstFilePath: string;
  secondFilePath: string;
  firstObject: unknown;
  secondObject: unknown;
  auditOptions: AuditOptions;
};

type OutputMode = "json" | "pretty";

type ParsedCliArgs = {
  positionalArgs: string[];
  outputMode: OutputMode;
  saveResult: boolean;
};

function sanitizeFileNamePart(value: string): string {
  return value
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    || "json";
}

function getFileStem(filePath: string): string {
  const fileName = basename(filePath);
  const extension = extname(fileName);

  return extension.length > 0 ? fileName.slice(0, -extension.length) : fileName;
}

function buildTimestampSuffix(date: Date): string {
  return date
    .toISOString()
    .replace(/[:.]/g, "-");
}

function buildAuditArtifactPath(firstFilePath: string, secondFilePath: string): string {
  const firstStem = sanitizeFileNamePart(getFileStem(firstFilePath));
  const secondStem = sanitizeFileNamePart(getFileStem(secondFilePath));
  const timestampSuffix = buildTimestampSuffix(new Date());

  return join(dirname(secondFilePath), `${firstStem}__vs__${secondStem}__${timestampSuffix}.audit.json`);
}

function saveAuditResult(result: AuditResult, firstFilePath: string, secondFilePath: string): string {
  const artifactPath = buildAuditArtifactPath(firstFilePath, secondFilePath);

  try {
    writeFileSync(artifactPath, JSON.stringify(result, null, 2), "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown file write error";
    throw new Error(`Unable to save audit result (${artifactPath}): ${message}`);
  }

  return artifactPath;
}

/**
 * Parses a raw CLI argument into JSON and rewrites parse failures
 * with a label so callers can tell which input was invalid.
 */
function parseJsonText(rawValue: string, label: string): unknown {
  try {
    return JSON.parse(rawValue);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown JSON parse error";
    throw new Error(`Invalid ${label}: ${message}`);
  }
}

/**
 * Parses the optional third CLI argument as AuditOptions. Callers can pass
 * either inline JSON or a path to a JSON file containing the options object.
 */
function parseAuditOptionsArgument(rawValue: string): AuditOptions {
  try {
    return parseJsonText(rawValue, "AuditOptions argument") as AuditOptions;
  } catch (parseError) {
    if (!existsSync(rawValue)) {
      throw parseError;
    }

    const loadedOptions = loadJsonFile(rawValue, "AuditOptions file");

    if (loadedOptions === null || typeof loadedOptions !== "object" || Array.isArray(loadedOptions)) {
      throw new Error(`Invalid AuditOptions file (${rawValue}): expected a JSON object.`);
    }

    return loadedOptions as AuditOptions;
  }
}

/**
 * Loads a JSON file from disk and rewrites both file-read and parse failures
 * with a label so the CLI can explain which selected file was invalid.
 */
function loadJsonFile(filePath: string, label: string): unknown {
  try {
    const fileContents = readFileSync(filePath, "utf8");
    return parseJsonText(fileContents, `${label} (${filePath})`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Invalid ")) {
      throw error;
    }

    const message = error instanceof Error ? error.message : "Unknown file read error";
    throw new Error(`Unable to read ${label} (${filePath}): ${message}`);
  }
}

/**
 * Opens the Windows picker twice, starting on Desktop and then reusing the
 * previous folder, so users can compare two JSON files without typing paths.
 */
function selectJsonFiles(): [string, string] {
  const firstFilePath = selectJsonFile({
    title: "Select the first JSON file to compare",
  });

  if (!firstFilePath) {
    throw new Error("File selection cancelled before choosing the first JSON file.");
  }

  const secondFilePath = selectJsonFile({
    title: "Select the second JSON file to compare",
    initialDirectory: getDefaultSelectionDirectory(firstFilePath),
  });

  if (!secondFilePath) {
    throw new Error("File selection cancelled before choosing the second JSON file.");
  }

  return [firstFilePath, secondFilePath];
}

/**
 * Resolves CLI input by keeping the existing raw argument mode and falling
 * back to interactive file selection when no JSON arguments were provided.
 */
function resolveCliInput(args: string[]): ResolvedCliInput {
  if (args.length === 0) {
    const [firstFilePath, secondFilePath] = selectJsonFiles();

    return {
      firstFilePath,
      secondFilePath,
      firstObject: loadJsonFile(firstFilePath, "first selected JSON file"),
      secondObject: loadJsonFile(secondFilePath, "second selected JSON file"),
      auditOptions: {},
    };
  }

  if (args.length === 2 || args.length === 3) {
    return {
      firstFilePath: args[0],
      secondFilePath: args[1],
      firstObject: loadJsonFile(args[0], "first JSON file"),
      secondObject: loadJsonFile(args[1], "second JSON file"),
      auditOptions: args[2] ? parseAuditOptionsArgument(args[2]) : {},
    };
  }

  throw new Error("Usage: npm run compare -- [--pretty] [--save] <json-file-1> <json-file-2> [audit-options-json-or-file] or run npm run compare [--save] to pick two JSON files.");
}

/**
 * Pulls output-mode flags out of the raw CLI args while leaving the existing
 * positional file and options contract intact for current consumers.
 */
function parseCliArgs(args: string[]): ParsedCliArgs {
  let outputMode: OutputMode = "json";
  let saveResult = false;
  const positionalArgs: string[] = [];

  for (const arg of args) {
    if (arg === "--pretty") {
      outputMode = "pretty";
      continue;
    }

    if (arg === "--json") {
      outputMode = "json";
      continue;
    }

    if (arg === "--save") {
      saveResult = true;
      continue;
    }

    positionalArgs.push(arg);
  }

  return {
    positionalArgs,
    outputMode,
    saveResult,
  };
}

/**
 * Serializes the audit result into stable, human-readable JSON
 * so the CLI can act as a simple stand-in for a frontend consumer.
 */
function formatResult(result: AuditResult, outputMode: OutputMode): string {
  if (outputMode === "pretty") {
    throw new Error("Pretty format requires source context.");
  }

  return JSON.stringify(result, null, 2);
}

/**
 * Acts as the proof-of-concept CLI entry point by reading two JSON
 * arguments, invoking the reusable audit helper, and printing the result.
 */
function main(): void {
  const args = process.argv.slice(2);

  try {
    const { positionalArgs, outputMode, saveResult } = parseCliArgs(args);
    const { firstFilePath, secondFilePath, firstObject, secondObject, auditOptions } = resolveCliInput(positionalArgs);
    const result = auditJson(firstObject, secondObject, auditOptions);
    let savedArtifactPath: string | undefined;

    if (saveResult) {
      savedArtifactPath = saveAuditResult(result, firstFilePath, secondFilePath);
    }

    if (outputMode === "pretty") {
      console.log(formatPrettyResult(result, {
        leftRoot: firstObject,
        rightRoot: secondObject,
      }));

      if (savedArtifactPath) {
        console.log(`\nSaved audit result: ${savedArtifactPath}`);
      }

      return;
    }

    console.log(formatResult(result, outputMode));

    if (savedArtifactPath) {
      console.log(`Saved audit result: ${savedArtifactPath}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(message);
    process.exitCode = 1;
  }
}

main();