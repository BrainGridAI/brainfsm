import { q } from "./machine.js";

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

const getProto = Object.getPrototypeOf;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const getDesc = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
const SKIP_KEYS: ReadonlySet<string> = new Set<string>([
  ...PROTECTED_KEYS,
  "__proto__",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

export const safeCorrelate = <Ctx>(
  correlate: ((ctx: Ctx) => object) | undefined,
  ctx: Ctx,
): Record<string, CorrelationPrimitive> => {
  try {
    const c = typeof correlate === "function" && correlate(ctx);
    if (c && typeof c === "object" && !Array.isArray(c)) {
      const p = getProto(c);
      if (!p || p === Object.prototype) {
        const buf: Record<string, CorrelationPrimitive> = Object.create(null);
        let kept = 0;
        for (const k of Object.keys(c)) {
          if (kept >= MAX_CORRELATION_KEYS) break;
          if (!SKIP_KEYS.has(k)) {
            try {
              const d = getDesc(c, k);
              if (d && "value" in d) {
                const v = d.value;
                if (
                  v === null ||
                  typeof v === "string" ||
                  typeof v === "boolean" ||
                  Number.isFinite(v)
                ) {
                  buf[k] = v as CorrelationPrimitive;
                  kept++;
                }
              }
            } catch {}
          }
        }
        return { ...buf };
      }
      q(c);
    }
  } catch {}
  return {};
};
