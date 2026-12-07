export type ProtectedCorrelationKey =
  | "requestId"
  | "route"
  | "method"
  | "action"
  | "userId"
  | "organizationId"
  | "clientAgent"
  | "timestamp"
  | "level"
  | "message"
  | "component"
  | "service"
  | "env"
  | "_time"
  | "from"
  | "event"
  | "to"
  | "machineName"
  | "effects"
  | "guardError"
  | "attempts";

export const PROTECTED_KEYS: readonly ProtectedCorrelationKey[] = Object.freeze(
  "requestId route method action userId organizationId clientAgent timestamp level message component service env _time from event to machineName effects guardError attempts".split(
    " ",
  ) as ProtectedCorrelationKey[],
);

export type CorrelationPrimitive = string | number | boolean | null;

export const MAX_CORRELATION_KEYS = 32;

const SKIP_KEYS: ReadonlySet<string> = new Set<string>([
  ...PROTECTED_KEYS,
  "__proto__",
  ...Object.getOwnPropertyNames(Object.prototype),
]);
const toStr = {}.toString;

export function safeCorrelate<Ctx>(
  correlate: ((ctx: Ctx) => object) | undefined,
  ctx: Ctx,
): Record<string, CorrelationPrimitive> {
  if (typeof correlate !== "function") return {};

  try {
    const c = correlate(ctx);
    if (!c || typeof c !== "object" || Array.isArray(c)) return {};
    const p = Object.getPrototypeOf(c);
    if (p !== Object.prototype && p !== null) {
      try {
        if (toStr.call(c) === "[object Promise]") (c as Promise<unknown>).catch(() => {});
      } catch {}
      return {};
    }
    const raw = c as Record<string, unknown>;
    const buf: Record<string, CorrelationPrimitive> = Object.create(null);
    let kept = 0;

    for (const k of Object.keys(raw)) {
      if (kept >= MAX_CORRELATION_KEYS) break;
      if (SKIP_KEYS.has(k)) continue;

      let d: PropertyDescriptor | undefined;
      try {
        d = Object.getOwnPropertyDescriptor(raw, k);
      } catch {
        continue;
      }
      if (!d || !("value" in d)) continue;

      const v = d.value;
      if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)) {
        buf[k] = v as CorrelationPrimitive;
        kept++;
      }
    }

    return { ...buf };
  } catch {
    return {};
  }
}
