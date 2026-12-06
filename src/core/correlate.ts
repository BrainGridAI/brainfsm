export const PROTECTED_KEYS = Object.freeze(
  "requestId route method action userId organizationId clientAgent timestamp level message component service env _time from event to machineName effects guardError attempts".split(
    " ",
  ) as unknown as readonly [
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
  ],
);

export type ProtectedCorrelationKey = (typeof PROTECTED_KEYS)[number];
export type CorrelationPrimitive = string | number | boolean | null;

export const MAX_CORRELATION_KEYS = 32;

const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);

export function safeCorrelate<Ctx>(
  correlate: ((ctx: Ctx) => Record<string, unknown>) | undefined,
  ctx: Ctx,
): Record<string, CorrelationPrimitive> {
  if (typeof correlate !== "function") return {};

  let raw: Record<string, unknown>;
  let keys: string[];
  try {
    const c = correlate(ctx);
    if (c === null || typeof c !== "object" || Array.isArray(c)) return {};
    const p = Object.getPrototypeOf(c);
    if (p !== Object.prototype && p !== null) return {};
    raw = c as Record<string, unknown>;
    keys = Object.keys(raw);
  } catch {
    return {};
  }

  const out: Record<string, CorrelationPrimitive> = {};
  let kept = 0;

  for (const k of keys) {
    if (kept >= MAX_CORRELATION_KEYS) break;
    if (PROTECTED_SET.has(k)) continue;

    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(raw, k);
    } catch {
      continue;
    }
    if (!d || !("value" in d)) continue;

    const v = d.value;
    if (
      v === null ||
      typeof v === "string" ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v))
    ) {
      if (k === "__proto__") {
        Object.defineProperty(out, k, {
          value: v,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        out[k] = v;
      }
      kept++;
    }
  }

  return out;
}
