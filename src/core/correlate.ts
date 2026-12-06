export const PROTECTED_KEYS = Object.freeze([
  "requestId",
  "route",
  "method",
  "action",
  "userId",
  "organizationId",
  "clientAgent",
  "timestamp",
  "level",
  "message",
  "component",
  "service",
  "env",
  "_time",
  "from",
  "event",
  "to",
  "machineName",
  "effects",
  "guardError",
  "attempts",
] as const);

export type ProtectedCorrelationKey = (typeof PROTECTED_KEYS)[number];
export type CorrelationPrimitive = string | number | boolean | null;

export const MAX_CORRELATION_KEYS = 32;

const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);

export function safeCorrelate<Ctx>(
  correlate: ((ctx: Ctx) => Record<string, unknown>) | undefined,
  ctx: Ctx,
): Record<string, CorrelationPrimitive> {
  if (typeof correlate !== "function") {
    return {};
  }

  let raw: Record<string, unknown>;
  let keys: string[];
  try {
    const candidate = correlate(ctx);
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      return {};
    }
    const proto = Object.getPrototypeOf(candidate);
    if (proto !== Object.prototype && proto !== null) {
      return {};
    }
    raw = candidate as Record<string, unknown>;
    keys = Object.keys(raw);
  } catch {
    return {};
  }

  const sanitized: Record<string, CorrelationPrimitive> = {};
  let kept = 0;

  for (const key of keys) {
    if (kept >= MAX_CORRELATION_KEYS) break;
    if (PROTECTED_SET.has(key)) {
      continue;
    }

    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(raw, key);
    } catch {
      continue;
    }
    if (!desc || !("value" in desc)) {
      continue;
    }

    const value = desc.value;
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      Object.defineProperty(sanitized, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      kept++;
    }
  }

  return sanitized;
}
