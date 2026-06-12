import type { AuditEntry, AuditResult } from "./audit";

const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;
const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const RED = "\u001b[31m";
const GREEN = "\u001b[32m";
const CYAN = "\u001b[36m";
const BG_RED = "\u001b[41;97m";
const BG_GREEN = "\u001b[42;30m";
const GUTTER = " | ";
const PANE_SPACER = " ";
const MIN_COLUMN_WIDTH = 24;
const MAX_RENDER_WIDTH = 160;

type PaneRenderOptions = {
  leftTitle: string;
  rightTitle: string;
  showLineNumbers?: boolean;
};

type PrettyFormatContext = {
  leftRoot: unknown;
  rightRoot: unknown;
};

type PaneLayout = {
  columnWidth: number;
  lineNumberWidth: number;
  showLineNumbers: boolean;
};

type DiffOp =
  | { kind: "equal"; text: string; leftLineNumber: number; rightLineNumber: number }
  | { kind: "remove"; text: string; leftLineNumber: number }
  | { kind: "add"; text: string; rightLineNumber: number };

type DiffRow =
  | { type: "equal"; text: string; leftLineNumber: number; rightLineNumber: number }
  | { type: "remove"; leftText: string; leftLineNumber: number }
  | { type: "add"; rightText: string; rightLineNumber: number }
  | { type: "change"; leftText: string; rightText: string; leftLineNumber: number; rightLineNumber: number };

type PathSegment = string | number;

function style(text: string, ...codes: string[]): string {
  if (text.length === 0 || !supportsColor()) {
    return text;
  }

  return `${codes.join("")}${text}${RESET}`;
}

function supportsColor(): boolean {
  return process.stdout.isTTY !== false;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

function padCell(text: string, width: number): string {
  return `${text}${" ".repeat(Math.max(width - visibleLength(text), 0))}`;
}

function padPlainText(text: string, width: number): string {
  return `${text}${" ".repeat(Math.max(width - text.length, 0))}`;
}

function truncatePlainText(text: string, width: number): string {
  if (width <= 0) {
    return "";
  }

  if (text.length <= width) {
    return text;
  }

  if (width === 1) {
    return "…";
  }

  return `${text.slice(0, width - 1)}…`;
}

function commonPrefixLength(leftText: string, rightText: string): number {
  const limit = Math.min(leftText.length, rightText.length);
  let index = 0;

  while (index < limit && leftText[index] === rightText[index]) {
    index += 1;
  }

  return index;
}

function commonSuffixLength(leftText: string, rightText: string, prefixLength: number): number {
  const leftLimit = leftText.length - prefixLength;
  const rightLimit = rightText.length - prefixLength;
  const limit = Math.min(leftLimit, rightLimit);
  let index = 0;

  while (
    index < limit
    && leftText[leftText.length - 1 - index] === rightText[rightText.length - 1 - index]
  ) {
    index += 1;
  }

  return index;
}

function highlightChangedLinePair(leftText: string, rightText: string): [string, string] {
  const prefixLength = commonPrefixLength(leftText, rightText);
  const suffixLength = commonSuffixLength(leftText, rightText, prefixLength);
  const leftSuffixStart = leftText.length - suffixLength;
  const rightSuffixStart = rightText.length - suffixLength;
  const leftPrefix = leftText.slice(0, prefixLength);
  const rightPrefix = rightText.slice(0, prefixLength);
  const leftMiddle = leftText.slice(prefixLength, leftSuffixStart);
  const rightMiddle = rightText.slice(prefixLength, rightSuffixStart);
  const leftSuffix = leftText.slice(leftSuffixStart);
  const rightSuffix = rightText.slice(rightSuffixStart);

  const renderedLeft = style("- ", RED)
    + style(leftPrefix, RED)
    + style(leftMiddle || " ", BG_RED)
    + style(leftSuffix, RED);
  const renderedRight = style("+ ", GREEN)
    + style(rightPrefix, GREEN)
    + style(rightMiddle || " ", BG_GREEN)
    + style(rightSuffix, GREEN);

  return [renderedLeft, renderedRight];
}

function stringifyValue(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }

  return JSON.stringify(value, null, 2).split("\n");
}

function isStructuredValue(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === "object";
}

function parseAuditPath(path: string): PathSegment[] {
  if (path === "$") {
    return [];
  }

  const normalizedPath = path.startsWith("$.") ? path.slice(2) : path.startsWith("$") ? path.slice(1) : path;
  const segments: PathSegment[] = [];
  const segmentPattern = /([^.[\]]+)|\[(\d+)\]/g;

  for (const match of normalizedPath.matchAll(segmentPattern)) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      segments.push(Number(match[2]));
    }
  }

  return segments;
}

function getValueAtPath(root: unknown, segments: PathSegment[]): unknown {
  let current = root;

  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) {
        return undefined;
      }

      current = current[segment];
      continue;
    }

    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }

    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

function resolveDisplayValues(change: AuditEntry, context: PrettyFormatContext): { leftValue: unknown; rightValue: unknown } {
  if (change.type === "REMOVE") {
    return {
      leftValue: change.oldValue,
      rightValue: undefined,
    };
  }

  if (change.type === "ADD") {
    return {
      leftValue: undefined,
      rightValue: change.newValue,
    };
  }

  const leftPathSegments = parseAuditPath(change.leftPath ?? change.path);
  const rightPathSegments = parseAuditPath(change.rightPath ?? change.path);
  const leftValueAtPath = getValueAtPath(context.leftRoot, leftPathSegments);
  const rightValueAtPath = getValueAtPath(context.rightRoot, rightPathSegments);
  const leftValue = leftValueAtPath ?? change.oldValue;
  const rightValue = rightValueAtPath ?? change.newValue;

  if (leftPathSegments.length === 0 || rightPathSegments.length === 0 || isStructuredValue(leftValue) || isStructuredValue(rightValue)) {
    return {
      leftValue,
      rightValue,
    };
  }

  const leftParentValue = getValueAtPath(context.leftRoot, leftPathSegments.slice(0, -1));
  const rightParentValue = getValueAtPath(context.rightRoot, rightPathSegments.slice(0, -1));

  if (isStructuredValue(leftParentValue) || isStructuredValue(rightParentValue)) {
    return {
      leftValue: leftParentValue,
      rightValue: rightParentValue,
    };
  }

  return {
    leftValue,
    rightValue,
  };
}

function buildDiffTable(leftLines: string[], rightLines: string[]): number[][] {
  const table = Array.from({ length: leftLines.length + 1 }, () => Array<number>(rightLines.length + 1).fill(0));

  for (let leftIndex = leftLines.length - 1; leftIndex >= 0; leftIndex -= 1) {
    for (let rightIndex = rightLines.length - 1; rightIndex >= 0; rightIndex -= 1) {
      if (leftLines[leftIndex] === rightLines[rightIndex]) {
        table[leftIndex][rightIndex] = table[leftIndex + 1][rightIndex + 1] + 1;
      } else {
        table[leftIndex][rightIndex] = Math.max(table[leftIndex + 1][rightIndex], table[leftIndex][rightIndex + 1]);
      }
    }
  }

  return table;
}

function diffLines(leftLines: string[], rightLines: string[]): DiffOp[] {
  const table = buildDiffTable(leftLines, rightLines);
  const operations: DiffOp[] = [];
  let leftIndex = 0;
  let rightIndex = 0;

  while (leftIndex < leftLines.length && rightIndex < rightLines.length) {
    if (leftLines[leftIndex] === rightLines[rightIndex]) {
      operations.push({
        kind: "equal",
        text: leftLines[leftIndex],
        leftLineNumber: leftIndex + 1,
        rightLineNumber: rightIndex + 1,
      });
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }

    if (table[leftIndex + 1][rightIndex] >= table[leftIndex][rightIndex + 1]) {
      operations.push({
        kind: "remove",
        text: leftLines[leftIndex],
        leftLineNumber: leftIndex + 1,
      });
      leftIndex += 1;
    } else {
      operations.push({
        kind: "add",
        text: rightLines[rightIndex],
        rightLineNumber: rightIndex + 1,
      });
      rightIndex += 1;
    }
  }

  while (leftIndex < leftLines.length) {
    operations.push({
      kind: "remove",
      text: leftLines[leftIndex],
      leftLineNumber: leftIndex + 1,
    });
    leftIndex += 1;
  }

  while (rightIndex < rightLines.length) {
    operations.push({
      kind: "add",
      text: rightLines[rightIndex],
      rightLineNumber: rightIndex + 1,
    });
    rightIndex += 1;
  }

  return operations;
}

function buildRows(leftLines: string[], rightLines: string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  const operations = diffLines(leftLines, rightLines);

  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];

    if (operation.kind === "equal") {
      rows.push({
        type: "equal",
        text: operation.text,
        leftLineNumber: operation.leftLineNumber,
        rightLineNumber: operation.rightLineNumber,
      });
      continue;
    }

    const removed: Array<{ text: string; leftLineNumber: number }> = [];
    const added: Array<{ text: string; rightLineNumber: number }> = [];

    while (index < operations.length && operations[index].kind !== "equal") {
      const currentOperation = operations[index];

      if (currentOperation.kind === "remove") {
        removed.push({
          text: currentOperation.text,
          leftLineNumber: currentOperation.leftLineNumber,
        });
      } else {
        added.push({
          text: currentOperation.text,
          rightLineNumber: currentOperation.rightLineNumber,
        });
      }

      index += 1;
    }

    index -= 1;

    const rowCount = Math.max(removed.length, added.length);

    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const leftEntry = removed[rowIndex];
      const rightEntry = added[rowIndex];

      if (leftEntry !== undefined && rightEntry !== undefined) {
        rows.push({
          type: "change",
          leftText: leftEntry.text,
          rightText: rightEntry.text,
          leftLineNumber: leftEntry.leftLineNumber,
          rightLineNumber: rightEntry.rightLineNumber,
        });
      } else if (leftEntry !== undefined) {
        rows.push({
          type: "remove",
          leftText: leftEntry.text,
          leftLineNumber: leftEntry.leftLineNumber,
        });
      } else if (rightEntry !== undefined) {
        rows.push({
          type: "add",
          rightText: rightEntry.text,
          rightLineNumber: rightEntry.rightLineNumber,
        });
      }
    }
  }

  return rows;
}

function renderCell(text: string, width: number, kind: "equal" | "remove" | "add"): string {
  const visibleText = truncatePlainText(text, width);

  if (kind === "equal") {
    return padCell(style(visibleText, DIM), width);
  }

  if (kind === "remove") {
    return padCell(style(visibleText, RED), width);
  }

  return padCell(style(visibleText, GREEN), width);
}

function renderChangedCells(leftText: string, rightText: string, width: number): [string, string] {
  const leftVisible = truncatePlainText(leftText, Math.max(width - 2, 0));
  const rightVisible = truncatePlainText(rightText, Math.max(width - 2, 0));
  const [leftCell, rightCell] = highlightChangedLinePair(leftVisible, rightVisible);

  return [padCell(leftCell, width), padCell(rightCell, width)];
}

function getTerminalWidth(): number {
  const terminalWidth = process.stdout.columns ?? 140;
  return Math.max((MIN_COLUMN_WIDTH * 2) + GUTTER.length, Math.min(terminalWidth, MAX_RENDER_WIDTH));
}

function getLineNumberWidth(leftLines: string[], rightLines: string[]): number {
  return Math.max(2, String(Math.max(leftLines.length, rightLines.length, 0)).length);
}

function buildPaneLayout(leftLines: string[], rightLines: string[], showLineNumbers: boolean): PaneLayout {
  const lineNumberWidth = showLineNumbers ? getLineNumberWidth(leftLines, rightLines) : 0;
  const totalWidth = getTerminalWidth();
  const lineNumberSectionWidth = showLineNumbers ? ((lineNumberWidth + PANE_SPACER.length) * 2) : 0;
  const columnWidth = Math.max(
    Math.floor((totalWidth - GUTTER.length - lineNumberSectionWidth) / 2),
    MIN_COLUMN_WIDTH,
  );

  return {
    columnWidth,
    lineNumberWidth,
    showLineNumbers,
  };
}

function renderLineNumber(value: number | undefined, width: number): string {
  if (width === 0) {
    return "";
  }

  if (value === undefined) {
    return " ".repeat(width);
  }

  return style(String(value).padStart(width, " "), DIM, CYAN);
}

function formatPaneHeader(title: string, layout: PaneLayout): string {
  if (!layout.showLineNumbers) {
    return padCell(style(title, BOLD, CYAN), layout.columnWidth);
  }

  const lineHeader = padCell(style("ln", BOLD, CYAN), layout.lineNumberWidth);
  const titleCell = padCell(style(title, BOLD, CYAN), layout.columnWidth);

  return `${lineHeader}${PANE_SPACER}${titleCell}`;
}

function formatPaneDivider(layout: PaneLayout): string {
  const lineSection = layout.showLineNumbers
    ? `${"-".repeat(layout.lineNumberWidth)}-${"-".repeat(layout.columnWidth)}`
    : "-".repeat(layout.columnWidth);

  return `${lineSection}-+-${lineSection}`;
}

function formatPaneCell(content: string, lineNumber: number | undefined, layout: PaneLayout): string {
  if (!layout.showLineNumbers) {
    return content;
  }

  return `${renderLineNumber(lineNumber, layout.lineNumberWidth)}${PANE_SPACER}${content}`;
}

function renderPaneRows(leftLines: string[], rightLines: string[], options: PaneRenderOptions): string[] {
  const layout = buildPaneLayout(leftLines, rightLines, options.showLineNumbers ?? false);
  const rows = buildRows(leftLines, rightLines);
  const lines = [
    `${formatPaneHeader(options.leftTitle, layout)}${GUTTER}${formatPaneHeader(options.rightTitle, layout)}`,
    formatPaneDivider(layout),
  ];

  if (rows.length === 0) {
    const emptyCell = padCell(style("(no value)", DIM), layout.columnWidth);
    lines.push(`${formatPaneCell(emptyCell, undefined, layout)}${GUTTER}${formatPaneCell(emptyCell, undefined, layout)}`);
    return lines;
  }

  for (const row of rows) {
    if (row.type === "equal") {
      const leftCell = renderCell(`  ${row.text}`, layout.columnWidth, "equal");
      const rightCell = renderCell(`  ${row.text}`, layout.columnWidth, "equal");
      lines.push(
        `${formatPaneCell(leftCell, row.leftLineNumber, layout)}${GUTTER}${formatPaneCell(rightCell, row.rightLineNumber, layout)}`,
      );
      continue;
    }

    if (row.type === "remove") {
      const leftCell = renderCell(`- ${row.leftText}`, layout.columnWidth, "remove");
      const rightCell = padPlainText("", layout.columnWidth);
      lines.push(
        `${formatPaneCell(leftCell, row.leftLineNumber, layout)}${GUTTER}${formatPaneCell(rightCell, undefined, layout)}`,
      );
      continue;
    }

    if (row.type === "add") {
      const leftCell = padPlainText("", layout.columnWidth);
      const rightCell = renderCell(`+ ${row.rightText}`, layout.columnWidth, "add");
      lines.push(
        `${formatPaneCell(leftCell, undefined, layout)}${GUTTER}${formatPaneCell(rightCell, row.rightLineNumber, layout)}`,
      );
      continue;
    }

    const [leftCell, rightCell] = renderChangedCells(row.leftText, row.rightText, layout.columnWidth);
    lines.push(
      `${formatPaneCell(leftCell, row.leftLineNumber, layout)}${GUTTER}${formatPaneCell(rightCell, row.rightLineNumber, layout)}`,
    );
  }

  return lines;
}

function renderColumns(change: AuditEntry, context: PrettyFormatContext): string[] {
  const { leftValue, rightValue } = resolveDisplayValues(change, context);
  const leftLines = stringifyValue(leftValue);
  const rightLines = stringifyValue(rightValue);

  return renderPaneRows(leftLines, rightLines, {
    leftTitle: "before",
    rightTitle: "after",
    showLineNumbers: true,
  });
}

function buildMoveSummary(change: AuditEntry, targetIndex: number | undefined): Record<string, unknown> {
  return {
    path: change.path,
    identity: change.identity ?? null,
    index: targetIndex ?? null,
  };
}

function renderMovePane(change: AuditEntry): string[] {
  return renderPaneRows(
    stringifyValue(buildMoveSummary(change, change.fromIndex)),
    stringifyValue(buildMoveSummary(change, change.toIndex)),
    {
      leftTitle: "from",
      rightTitle: "to",
      showLineNumbers: false,
    },
  );
}

function formatChangeHeader(change: AuditEntry, index: number): string {
  const identity = change.identity ? ` (${change.identity})` : "";

  if (change.type === "MOVE") {
    return style(
      `${index + 1}. MOVE ${change.path}${identity} ${change.fromIndex ?? "?"} -> ${change.toIndex ?? "?"}`,
      BOLD,
    );
  }

  return style(`${index + 1}. ${change.type} ${change.path}${identity}`, BOLD);
}

function formatSummary(result: AuditResult): string[] {
  const { summary } = result;
  const headline = result.equal
    ? style("No differences found.", BOLD, GREEN)
    : style(`Found ${summary.totalChanges} change${summary.totalChanges === 1 ? "" : "s"}.`, BOLD);

  return [
    headline,
    `${summary.updates} update${summary.updates === 1 ? "" : "s"}, ${summary.adds} add${summary.adds === 1 ? "" : "s"}, ${summary.removes} remove${summary.removes === 1 ? "" : "s"}, ${summary.moves} move${summary.moves === 1 ? "" : "s"}, ${summary.diagnostics} diagnostic${summary.diagnostics === 1 ? "" : "s"}`,
  ];
}

function renderDiagnostics(result: AuditResult): string[] {
  if (result.diagnostics.length === 0) {
    return [];
  }

  return [
    "",
    style("Diagnostics", BOLD),
    ...result.diagnostics.map((diagnostic) => `- ${diagnostic.code} ${diagnostic.path}: ${diagnostic.message}`),
  ];
}

export function formatPrettyResult(result: AuditResult, context: PrettyFormatContext): string {
  const sections = [...formatSummary(result)];

  for (const [index, change] of result.changes.entries()) {
    sections.push("");
    sections.push(formatChangeHeader(change, index));

    if (change.type === "MOVE") {
      sections.push(...renderMovePane(change));

      if (change.oldValue === undefined && change.newValue === undefined) {
        continue;
      }
    }

    sections.push(...renderColumns(change, context));
  }

  sections.push(...renderDiagnostics(result));

  return sections.join("\n");
}