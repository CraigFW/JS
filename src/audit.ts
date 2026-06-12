export type AuditEntryType = "ADD" | "REMOVE" | "UPDATE" | "MOVE";
export type AuditIdentitySource = "path-field" | "path-resolver" | "fallback-field" | "fingerprint" | "primitive";
export type AuditConfidence = "high" | "fallback";
export type AuditDiagnosticCode = "AMBIGUOUS_ARRAY_IDENTITY" | "FINGERPRINT_IDENTITY_USED";
export type IdentityResolverContext = {
  path: string;
  index?: number;
};
export type IdentityRule = string | readonly string[] | ((value: unknown, context: IdentityResolverContext) => string | undefined);
export type AuditOptions = {
  identityByPath?: Record<string, IdentityRule>;
  fallbackIdentityFields?: readonly string[];
  ambiguousArrayStrategy?: "skip" | "fingerprint";
  detectMoves?: boolean;
};

export type AuditEntry = {
  path: string;
  type: AuditEntryType;
  oldValue?: unknown;
  newValue?: unknown;
  valueType: string | null;
  leftPath?: string;
  rightPath?: string;
  identity?: string;
  identitySource?: AuditIdentitySource;
  confidence?: AuditConfidence;
  fromIndex?: number;
  toIndex?: number;
};

export type AuditDiagnostic = {
  code: AuditDiagnosticCode;
  path: string;
  message: string;
};

export type AuditSummary = {
  totalChanges: number;
  adds: number;
  removes: number;
  updates: number;
  moves: number;
  diagnostics: number;
};

export type AuditResult = {
  equal: boolean;
  summary: AuditSummary;
  changes: AuditEntry[];
  diagnostics: AuditDiagnostic[];
};

type IdentityResolution = {
  token?: string;
  identity?: string;
  source?: AuditIdentitySource;
  confidence?: AuditConfidence;
};

type ScalarIdentityCandidate = {
  field: string;
  value: string;
};

type DiffTraversalContext = {
  leftPath: string;
  rightPath: string;
  identity?: string;
  identitySource?: AuditIdentitySource;
  confidence?: AuditConfidence;
};

const DEFAULT_FALLBACK_IDENTITY_FIELDS = ["id", "name", "abbreviation", "product", "licensing", "key", "code"] as const;
const CHANGE_ORDER: Record<AuditEntryType, number> = {
  MOVE: 0,
  UPDATE: 1,
  ADD: 2,
  REMOVE: 3,
};

/**
 * Narrows an unknown value to a plain object so later helpers can
 * safely inspect keys without treating arrays as record-like values.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Converts primitive identity candidates into strings and rejects
 * complex values that cannot be used directly as stable identifiers.
 */
function toScalarIdentity(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return undefined;
}

/**
 * Normalizes JSONPath-like lookup strings so callers can match rules
 * whether they use root-prefixed paths or plain dotted paths.
 */
function normalizeLookupPath(path: string): string {
  if (path === "$") {
    return path;
  }

  const withoutRoot = path.startsWith("$.") ? path.slice(2) : path;

  return withoutRoot.replace(/\[\d+\]/g, "");
}

/**
 * Generates equivalent path variants for identity lookup so the helper
 * can resolve configuration regardless of how the caller wrote the path.
 */
function getPathCandidates(path: string): string[] {
  const normalizedPath = normalizeLookupPath(path);
  const candidates = new Set<string>([path, normalizedPath]);

  if (normalizedPath !== "$") {
    candidates.add(`$.${normalizedPath}`);
  }

  if (path !== "$" && !path.startsWith("$.")) {
    candidates.add(`$.${path}`);
  }

  return [...candidates];
}

/**
 * Appends a diagnostic once per code/path pair so repeated fallback
 * behavior does not flood the result with duplicate warnings.
 */
function pushDiagnostic(diagnostics: AuditDiagnostic[], diagnostic: AuditDiagnostic): void {
  if (diagnostics.some((entry) => entry.code === diagnostic.code && entry.path === diagnostic.path)) {
    return;
  }

  diagnostics.push(diagnostic);
}

/**
 * Walks a dotted field path such as `metadata.name` against a record
 * and returns undefined as soon as any segment is missing or not an object.
 */
function getValueByPath(record: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split(".");
  let current: unknown = record;

  for (const part of parts) {
    if (!isRecord(current)) {
      return undefined;
    }

    current = current[part];
  }

  return current;
}

function buildObjectPath(basePath: string, key: string): string {
  return basePath === "$" ? `$.${key}` : `${basePath}.${key}`;
}

function buildArrayPath(basePath: string, index: number): string {
  return `${basePath}[${index}]`;
}

function buildTraversalContext(path: string): DiffTraversalContext {
  return {
    leftPath: path,
    rightPath: path,
  };
}

function attachContext(change: AuditEntry, context: DiffTraversalContext): AuditEntry {
  const contextualizedChange: AuditEntry = { ...change };

  if (context.leftPath !== change.path) {
    contextualizedChange.leftPath = context.leftPath;
  }

  if (context.rightPath !== change.path) {
    contextualizedChange.rightPath = context.rightPath;
  }

  if (contextualizedChange.identity === undefined && context.identity !== undefined) {
    contextualizedChange.identity = context.identity;
  }

  if (contextualizedChange.identitySource === undefined && context.identitySource !== undefined) {
    contextualizedChange.identitySource = context.identitySource;
  }

  if (contextualizedChange.confidence === undefined && context.confidence !== undefined) {
    contextualizedChange.confidence = context.confidence;
  }

  return contextualizedChange;
}

function splitIdentifierField(field: string): string[] {
  return field
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+|\s+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length > 0);
}

/**
 * Finds a direct scalar property whose name looks like an identifier,
 * preferring exact `id` matches before tokenized id suffix/prefix matches.
 */
function getIdLikeIdentityCandidate(record: Record<string, unknown>): ScalarIdentityCandidate | undefined {
  const entries = Object.entries(record)
    .map(([field, rawValue]) => {
      const value = toScalarIdentity(rawValue);

      return value === undefined
        ? undefined
        : {
          field,
          lowerField: field.toLowerCase(),
          value,
        };
    })
    .filter((entry): entry is { field: string; lowerField: string; value: string } => entry !== undefined);

  const exactIdCandidate = entries.find((entry) => entry.lowerField === "id");

  if (exactIdCandidate) {
    return {
      field: exactIdCandidate.field,
      value: exactIdCandidate.value,
    };
  }

  const containsIdCandidate = entries.find((entry) => splitIdentifierField(entry.field).includes("id"));

  if (!containsIdCandidate) {
    return undefined;
  }

  return {
    field: containsIdCandidate.field,
    value: containsIdCandidate.value,
  };
}

/**
 * Looks up a configured identity rule for the current array path using
 * all normalized path variants supported by the helper.
 */
function getConfiguredIdentityRule(arrayPath: string, options: AuditOptions): IdentityRule | undefined {
  const rules = options.identityByPath;

  if (!rules) {
    return undefined;
  }

  for (const candidate of getPathCandidates(arrayPath)) {
    const rule = rules[candidate];

    if (rule !== undefined) {
      return rule;
    }
  }

  return undefined;
}

/**
 * Recursively sorts object keys while preserving array order so later
 * comparisons are stable without erasing user-intended list ordering.
 */
function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeJson(item));
  }

  if (isRecord(value)) {
    const entries = Object.entries(value)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      .map(([key, nestedValue]) => [key, normalizeJson(nestedValue)]);

    return Object.fromEntries(entries);
  }

  return value;
}

/**
 * Produces a deterministic string form of a JSON value after key
 * normalization so it can be reused for hashing, sorting, and fallback identity.
 */
function stringifyNormalized(value: unknown): string {
  return JSON.stringify(normalizeJson(value));
}

/**
 * Produces a stable audit-friendly value type label that matches the
 * shape expected by downstream consumers of the CLI output.
 */
function getValueType(value: unknown): string | null {
  if (value === null) {
    return null;
  }

  if (Array.isArray(value)) {
    return "Array";
  }

  if (typeof value === "object") {
    return "Object";
  }

  return typeof value;
}

/**
 * Compares two already-normalized JSON values for semantic equality without
 * depending on insertion order of object keys.
 */
function areEqual(leftValue: unknown, rightValue: unknown): boolean {
  if (leftValue === rightValue) {
    return true;
  }

  if (getValueType(leftValue) !== getValueType(rightValue)) {
    return false;
  }

  if (Array.isArray(leftValue) || Array.isArray(rightValue) || isRecord(leftValue) || isRecord(rightValue)) {
    return stringifyNormalized(leftValue) === stringifyNormalized(rightValue);
  }

  return false;
}

/**
 * Resolves identity from an explicit rule by supporting resolver functions,
 * single field paths, or composite field-path arrays.
 */
function resolveIdentityFromRule(
  value: unknown,
  arrayPath: string,
  rule: IdentityRule,
  index: number | undefined,
): IdentityResolution {
  if (typeof rule === "function") {
    const identity = rule(value, { path: arrayPath, index });

    if (identity) {
      return {
        token: `resolver:${identity}`,
        identity,
        source: "path-resolver",
        confidence: "high",
      };
    }

    return {};
  }

  if (!isRecord(value)) {
    return {};
  }

  if (typeof rule === "string") {
    const resolved = toScalarIdentity(getValueByPath(value, rule));

    if (resolved !== undefined) {
      return {
        token: `${rule}:${resolved}`,
        identity: `${rule}:${resolved}`,
        source: "path-field",
        confidence: "high",
      };
    }

    return {};
  }

  const parts = rule
    .map((fieldPath) => {
      const resolved = toScalarIdentity(getValueByPath(value, fieldPath));

      return resolved === undefined ? undefined : `${fieldPath}:${resolved}`;
    })
    .filter((part): part is string => part !== undefined);

  if (parts.length === rule.length) {
    const identity = parts.join("|");

    return {
      token: identity,
      identity,
      source: "path-field",
      confidence: "high",
    };
  }

  return {};
}

/**
 * Resolves the best available identity for an array item by trying
 * configured rules, primitive values, fallback fields, and optionally a fingerprint.
 */
function resolveIdentity(
  value: unknown,
  arrayPath: string,
  options: AuditOptions,
  diagnostics: AuditDiagnostic[],
  index?: number,
): IdentityResolution {
  const configuredRule = getConfiguredIdentityRule(arrayPath, options);

  if (configuredRule) {
    const configuredResolution = resolveIdentityFromRule(value, arrayPath, configuredRule, index);

    if (configuredResolution.token) {
      return configuredResolution;
    }
  }

  if (value === null) {
    return {
      token: "null:null",
      identity: "null:null",
      source: "primitive",
      confidence: "high",
    };
  }

  const primitiveIdentity = toScalarIdentity(value);

  if (primitiveIdentity !== undefined) {
    return {
      token: `${typeof value}:${primitiveIdentity}`,
      identity: `${typeof value}:${primitiveIdentity}`,
      source: "primitive",
      confidence: "high",
    };
  }

  if (Array.isArray(value) || isRecord(value)) {
    const fallbackIdentityFields = options.fallbackIdentityFields ?? DEFAULT_FALLBACK_IDENTITY_FIELDS;

    if (isRecord(value)) {
      const idLikeCandidate = getIdLikeIdentityCandidate(value);

      if (idLikeCandidate) {
        return {
          token: `${idLikeCandidate.field}:${idLikeCandidate.value}`,
          identity: `${idLikeCandidate.field}:${idLikeCandidate.value}`,
          source: "fallback-field",
          confidence: "high",
        };
      }

      for (const field of fallbackIdentityFields) {
        const resolved = toScalarIdentity(getValueByPath(value, field));

        if (resolved !== undefined) {
          return {
            token: `${field}:${resolved}`,
            identity: `${field}:${resolved}`,
            source: "fallback-field",
            confidence: "high",
          };
        }
      }
    }

    if ((options.ambiguousArrayStrategy ?? "fingerprint") === "fingerprint") {
      pushDiagnostic(diagnostics, {
        code: "FINGERPRINT_IDENTITY_USED",
        path: arrayPath,
        message: "Falling back to fingerprint matching for this array path because no stable identity was available.",
      });

      return {
        token: `fingerprint:${stringifyNormalized(value)}`,
        identity: `fingerprint:${stringifyNormalized(value)}`,
        source: "fingerprint",
        confidence: "fallback",
      };
    }

    pushDiagnostic(diagnostics, {
      code: "AMBIGUOUS_ARRAY_IDENTITY",
      path: arrayPath,
      message: "Skipping move detection for this array path because no stable identity was available.",
    });
  }

  return {};
}

type OccurrenceRecord = {
  occurrenceKey: string;
  identity: string;
  source: AuditIdentitySource;
  confidence: AuditConfidence;
};

/**
 * Converts an array into occurrence-aware identity records so duplicate
 * items can still be matched deterministically across old and new arrays.
 */
function buildOccurrenceRecords(
  values: unknown[],
  arrayPath: string,
  options: AuditOptions,
  diagnostics: AuditDiagnostic[],
): OccurrenceRecord[] | undefined {
  const counts = new Map<string, number>();
  const records: OccurrenceRecord[] = [];

  for (let index = 0; index < values.length; index += 1) {
    const resolution = resolveIdentity(values[index], arrayPath, options, diagnostics, index);

    if (!resolution.token || !resolution.identity || !resolution.source || !resolution.confidence) {
      return undefined;
    }

    const count = (counts.get(resolution.token) ?? 0) + 1;

    counts.set(resolution.token, count);
    records.push({
      occurrenceKey: `${resolution.token}#${count}`,
      identity: resolution.identity,
      source: resolution.source,
      confidence: resolution.confidence,
    });
  }

  return records;
}

/**
 * Computes the longest increasing subsequence of matching keys so the
 * helper can suppress noisy move events for items that are already in stable order.
 */
function getStableMoveKeys(leftKeys: string[], rightKeys: string[]): Set<string> {
  const rightIndexByKey = new Map<string, number>();

  rightKeys.forEach((key, index) => {
    rightIndexByKey.set(key, index);
  });

  const commonSequence = leftKeys
    .map((key, oldIndex) => {
      const newIndex = rightIndexByKey.get(key);

      return newIndex === undefined ? undefined : { key, oldIndex, newIndex };
    })
    .filter((entry): entry is { key: string; oldIndex: number; newIndex: number } => entry !== undefined);

  if (commonSequence.length === 0) {
    return new Set<string>();
  }

  const tails: number[] = [];
  const tailIndices: number[] = [];
  const previousIndices = new Array<number>(commonSequence.length).fill(-1);

  for (let index = 0; index < commonSequence.length; index += 1) {
    const { newIndex } = commonSequence[index];
    let low = 0;
    let high = tails.length;

    while (low < high) {
      const middle = Math.floor((low + high) / 2);

      if (tails[middle] < newIndex) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    if (low > 0) {
      previousIndices[index] = tailIndices[low - 1];
    }

    tails[low] = newIndex;
    tailIndices[low] = index;
  }

  const stableKeys = new Set<string>();
  let sequenceIndex = tailIndices[tails.length - 1];

  while (sequenceIndex !== undefined && sequenceIndex >= 0) {
    stableKeys.add(commonSequence[sequenceIndex].key);
    sequenceIndex = previousIndices[sequenceIndex];
  }

  return stableKeys;
}

/**
 * Emits additions, removals, updates, and optional moves by recursively
 * comparing arrays through their resolved semantic identities.
 */
function diffArrays(
  leftValue: unknown[],
  rightValue: unknown[],
  path: string,
  options: AuditOptions,
  diagnostics: AuditDiagnostic[],
  context: DiffTraversalContext,
): AuditEntry[] {
  const leftRecords = buildOccurrenceRecords(leftValue, path, options, diagnostics);
  const rightRecords = buildOccurrenceRecords(rightValue, path, options, diagnostics);

  if (!leftRecords || !rightRecords) {
    const changes: AuditEntry[] = [];
    const sharedLength = Math.min(leftValue.length, rightValue.length);

    for (let index = 0; index < sharedLength; index += 1) {
      const leftPath = buildArrayPath(context.leftPath, index);
      const rightPath = buildArrayPath(context.rightPath, index);

      changes.push(...diffValues(
        leftValue[index],
        rightValue[index],
        buildArrayPath(path, index),
        options,
        diagnostics,
        {
          ...context,
          leftPath,
          rightPath,
        },
      ));
    }

    for (let index = sharedLength; index < leftValue.length; index += 1) {
      changes.push(attachContext({
        path: buildArrayPath(path, index),
        type: "REMOVE",
        oldValue: leftValue[index],
        valueType: getValueType(leftValue[index]),
      }, {
        ...context,
        leftPath: buildArrayPath(context.leftPath, index),
        rightPath: buildArrayPath(context.rightPath, index),
      }));
    }

    for (let index = sharedLength; index < rightValue.length; index += 1) {
      changes.push(attachContext({
        path: buildArrayPath(path, index),
        type: "ADD",
        newValue: rightValue[index],
        valueType: getValueType(rightValue[index]),
      }, {
        ...context,
        leftPath: buildArrayPath(context.leftPath, index),
        rightPath: buildArrayPath(context.rightPath, index),
      }));
    }

    return changes;
  }

  const leftIndexByKey = new Map<string, number>();
  const leftRecordByKey = new Map<string, OccurrenceRecord>();
  const rightIndexByKey = new Map<string, number>();
  const rightRecordByKey = new Map<string, OccurrenceRecord>();
  const stableKeys = getStableMoveKeys(
    leftRecords.map((record) => record.occurrenceKey),
    rightRecords.map((record) => record.occurrenceKey),
  );
  const changes: AuditEntry[] = [];

  leftRecords.forEach((record, index) => {
    leftIndexByKey.set(record.occurrenceKey, index);
    leftRecordByKey.set(record.occurrenceKey, record);
  });

  rightRecords.forEach((record, index) => {
    rightIndexByKey.set(record.occurrenceKey, index);
    rightRecordByKey.set(record.occurrenceKey, record);
  });

  leftRecords.forEach((record, oldIndex) => {
    if (rightIndexByKey.has(record.occurrenceKey)) {
      return;
    }

    changes.push(attachContext({
      path: buildArrayPath(path, oldIndex),
      type: "REMOVE",
      oldValue: leftValue[oldIndex],
      valueType: getValueType(leftValue[oldIndex]),
      identity: record.identity,
      identitySource: record.source,
      confidence: record.confidence,
    }, {
      ...context,
      leftPath: buildArrayPath(context.leftPath, oldIndex),
      rightPath: buildArrayPath(context.rightPath, oldIndex),
    }));
  });

  rightRecords.forEach((record, newIndex) => {
    if (leftIndexByKey.has(record.occurrenceKey)) {
      return;
    }

    changes.push(attachContext({
      path: buildArrayPath(path, newIndex),
      type: "ADD",
      newValue: rightValue[newIndex],
      valueType: getValueType(rightValue[newIndex]),
      identity: record.identity,
      identitySource: record.source,
      confidence: record.confidence,
    }, {
      ...context,
      leftPath: buildArrayPath(context.leftPath, newIndex),
      rightPath: buildArrayPath(context.rightPath, newIndex),
    }));
  });

  leftRecords.forEach((record, oldIndex) => {
    const newIndex = rightIndexByKey.get(record.occurrenceKey);
    const rightRecord = rightRecordByKey.get(record.occurrenceKey);

    if (newIndex === undefined || !rightRecord) {
      return;
    }

    if (options.detectMoves !== false && oldIndex !== newIndex && !stableKeys.has(record.occurrenceKey)) {
      changes.push(attachContext({
        path: buildArrayPath(path, newIndex),
        type: "MOVE",
        valueType: getValueType(rightValue[newIndex]),
        identity: rightRecord.identity,
        identitySource: rightRecord.source,
        confidence: rightRecord.confidence,
        fromIndex: oldIndex,
        toIndex: newIndex,
      }, {
        ...context,
        leftPath: buildArrayPath(context.leftPath, oldIndex),
        rightPath: buildArrayPath(context.rightPath, newIndex),
      }));
    }

    changes.push(...diffValues(
      leftValue[oldIndex],
      rightValue[newIndex],
      buildArrayPath(path, newIndex),
      options,
      diagnostics,
      {
        leftPath: buildArrayPath(context.leftPath, oldIndex),
        rightPath: buildArrayPath(context.rightPath, newIndex),
        identity: rightRecord.identity,
        identitySource: rightRecord.source,
        confidence: rightRecord.confidence,
      },
    ));
  });

  return changes;
}

/**
 * Recursively compares normalized JSON values, using identity-aware array
 * matching when possible so deletions do not cascade into positional updates.
 */
function diffValues(
  leftValue: unknown,
  rightValue: unknown,
  path: string,
  options: AuditOptions,
  diagnostics: AuditDiagnostic[],
  context: DiffTraversalContext = buildTraversalContext(path),
): AuditEntry[] {
  if (areEqual(leftValue, rightValue)) {
    return [];
  }

  if (Array.isArray(leftValue) && Array.isArray(rightValue)) {
    return diffArrays(leftValue, rightValue, path, options, diagnostics, context);
  }

  if (isRecord(leftValue) && isRecord(rightValue)) {
    const changes: AuditEntry[] = [];
    const allKeys = new Set([...Object.keys(leftValue), ...Object.keys(rightValue)]);

    for (const key of [...allKeys].sort((leftKey, rightKey) => leftKey.localeCompare(rightKey))) {
      const nextPath = buildObjectPath(path, key);
      const nextLeftPath = buildObjectPath(context.leftPath, key);
      const nextRightPath = buildObjectPath(context.rightPath, key);
      const hasLeftKey = Object.hasOwn(leftValue, key);
      const hasRightKey = Object.hasOwn(rightValue, key);

      if (!hasRightKey) {
        changes.push(attachContext({
          path: nextPath,
          type: "REMOVE",
          oldValue: leftValue[key],
          valueType: getValueType(leftValue[key]),
        }, {
          ...context,
          leftPath: nextLeftPath,
          rightPath: nextRightPath,
        }));
        continue;
      }

      if (!hasLeftKey) {
        changes.push(attachContext({
          path: nextPath,
          type: "ADD",
          newValue: rightValue[key],
          valueType: getValueType(rightValue[key]),
        }, {
          ...context,
          leftPath: nextLeftPath,
          rightPath: nextRightPath,
        }));
        continue;
      }

      changes.push(...diffValues(
        leftValue[key],
        rightValue[key],
        nextPath,
        options,
        diagnostics,
        {
          ...context,
          leftPath: nextLeftPath,
          rightPath: nextRightPath,
        },
      ));
    }

    return changes;
  }

  return [attachContext({
      path,
      type: "UPDATE",
      oldValue: leftValue,
      newValue: rightValue,
      valueType: getValueType(rightValue),
    }, context)];
}

/**
 * Sorts change entries into a deterministic order so repeated runs on
 * the same inputs produce the same output shape for downstream consumers.
 */
function sortChanges(changes: AuditEntry[]): AuditEntry[] {
  return [...changes].sort((left, right) => {
    const pathComparison = left.path.localeCompare(right.path);

    if (pathComparison !== 0) {
      return pathComparison;
    }

    return CHANGE_ORDER[left.type] - CHANGE_ORDER[right.type];
  });
}

/**
 * Reduces the detailed change list into summary counts that are cheap
 * for a frontend to display before rendering individual entries.
 */
function buildSummary(changes: AuditEntry[], diagnostics: AuditDiagnostic[]): AuditSummary {
  return changes.reduce<AuditSummary>(
    (summary, change) => {
      summary.totalChanges += 1;

      if (change.type === "ADD") {
        summary.adds += 1;
      } else if (change.type === "REMOVE") {
        summary.removes += 1;
      } else if (change.type === "MOVE") {
        summary.moves += 1;
      } else {
        summary.updates += 1;
      }

      return summary;
    },
    {
      totalChanges: 0,
      adds: 0,
      removes: 0,
      updates: 0,
      moves: 0,
      diagnostics: diagnostics.length,
    },
  );
}

/**
 * Compares two JSON values end to end by normalizing object keys,
 * diffing arrays by semantic identity where available, and returning
 * a structured audit result for CLI or frontend consumers.
 */
export function auditJson(leftInput: unknown, rightInput: unknown, options: AuditOptions = {}): AuditResult {
  const diagnostics: AuditDiagnostic[] = [];
  const leftObject = normalizeJson(leftInput);
  const rightObject = normalizeJson(rightInput);
  const changes = sortChanges(diffValues(leftObject, rightObject, "$", options, diagnostics, buildTraversalContext("$")));

  return {
    equal: changes.length === 0,
    summary: buildSummary(changes, diagnostics),
    changes,
    diagnostics,
  };
}