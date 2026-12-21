import { describe, expect, it } from "vitest";
import { defineMachine } from "../../src/index.js";

/** FSM-10 R1: a guard that returns a promise is a fault, and its rejection is always handled. */
describe("FSM-10 R1: a guard promise", () => {
  const guardOn = (value: unknown) =>
    defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: {
        A: { GO: [{ to: "B", guard: () => value as boolean }] },
        B: {},
      },
    });

  class NeedsTwo<T> extends Promise<T> {
    constructor(run: ConstructorParameters<typeof Promise<T>>[0], two?: number) {
      if (two === undefined && NeedsTwo.strict) throw new Error("needs two");
      super(run);
    }
    static strict = false;
  }
  class BadSpecies<T> extends Promise<T> {
    static override get [Symbol.species](): PromiseConstructor {
      throw new Error("oops");
    }
  }
  const cases: [string, () => { promise: Promise<unknown>; calls: () => number }][] = [
    [
      "an own constructor getter that returns Promise",
      () => {
        let calls = 0;
        const promise = Promise.reject(new Error("guard"));
        Object.defineProperty(promise, "constructor", {
          configurable: true,
          get: () => {
            calls += 1;
            return Promise;
          },
        });
        return { promise, calls: () => calls };
      },
    ],
    [
      "an own constructor getter that throws",
      () => {
        let calls = 0;
        const promise = Promise.reject(new Error("guard"));
        Object.defineProperty(promise, "constructor", {
          configurable: true,
          get: () => {
            calls += 1;
            throw new Error("oops");
          },
        });
        return { promise, calls: () => calls };
      },
    ],
    [
      "a null prototype and an own constructor getter that throws",
      () => {
        let calls = 0;
        const promise = Promise.reject(new Error("guard"));
        Object.setPrototypeOf(promise, null);
        Object.defineProperty(promise, "constructor", {
          configurable: true,
          get: () => {
            calls += 1;
            throw new Error("oops");
          },
        });
        return { promise, calls: () => calls };
      },
    ],
    [
      "a non-configurable writable constructor of null",
      () => {
        const promise = Promise.reject(new Error("guard"));
        Object.defineProperty(promise, "constructor", { value: null, writable: true });
        return { promise, calls: () => 0 };
      },
    ],
    [
      "a frozen native promise",
      () => ({ promise: Object.freeze(Promise.reject(new Error("guard"))), calls: () => 0 }),
    ],
    [
      "a subclass whose species getter throws",
      () => ({ promise: BadSpecies.reject(new Error("guard")), calls: () => 0 }),
    ],
    [
      "a subclass whose constructor throws",
      () => {
        const promise = NeedsTwo.reject(new Error("guard"));
        NeedsTwo.strict = true;
        return { promise, calls: () => 0 };
      },
    ],
  ];

  for (const [label, make] of cases) {
    it(`FSM-10 AC1: a rejected guard promise with ${label} gives GUARD_FAULT and no unhandled rejection`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const { promise, calls } = make();
        expect(guardOn(promise).transition("A", "GO", {})).toMatchObject({
          ok: false,
          reason: "GUARD_FAULT",
        });
        // The core puts an own constructor of Promise first, so it runs no getter of the caller's.
        expect(calls()).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        NeedsTwo.strict = false;
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }

  it("FSM-10 AC1: a non-configurable constructor getter that returns Promise runs one time, and the rejection is handled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let calls = 0;
      const promise = Promise.reject(new Error("guard"));
      Object.defineProperty(promise, "constructor", {
        get: () => {
          calls += 1;
          return Promise;
        },
      });
      expect(guardOn(promise).transition("A", "GO", {})).toMatchObject({ reason: "GUARD_FAULT" });
      expect(calls).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("FSM-10 AC1: a non-extensible guard promise with an inherited constructor getter is handled through that getter", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let calls = 0;
      class Counted<T> extends Promise<T> {}
      Object.defineProperty(Counted.prototype, "constructor", {
        get() {
          calls += 1;
          return Promise;
        },
      });
      const promise = Object.preventExtensions(Counted.reject(new Error("guard")));
      expect(guardOn(promise).transition("A", "GO", {})).toMatchObject({ reason: "GUARD_FAULT" });
      expect(calls).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("FSM-10 AC1: a guard promise keeps its own constructor property as it was", () => {
    const getter = () => Promise;
    const promise = Promise.reject(new Error("guard"));
    Object.defineProperty(promise, "constructor", { configurable: true, get: getter });
    const before = Object.getOwnPropertyDescriptor(promise, "constructor");
    const plain = Promise.reject(new Error("guard"));
    for (const value of [promise, plain]) guardOn(value).transition("A", "GO", {});
    expect(Object.getOwnPropertyDescriptor(promise, "constructor")).toEqual(before);
    expect(Object.getOwnPropertyNames(plain)).toEqual([]);
  });

  it("FSM-10 AC1: a guard that returns a plain object gives GUARD_FAULT and the object is not changed", () => {
    const value = { ok: 1 };
    expect(guardOn(value).transition("A", "GO", {})).toMatchObject({ reason: "GUARD_FAULT" });
    expect(Object.getOwnPropertyNames(value)).toEqual(["ok"]);
  });
});

describe("FSM-10 R1: the limit of marking a promise handled", () => {
  it("FSM-10 AC1: no built-in attaches a handler to a promise whose own constructor getter throws", async () => {
    const tries: string[] = [];
    const makeHostile = () => {
      const p = Promise.reject(new Error("guard"));
      Object.defineProperty(p, "constructor", {
        configurable: true,
        get: () => {
          throw new Error("oops");
        },
      });
      return p;
    };
    for (const [name, attach] of [
      [
        "Promise.prototype.then",
        (p: Promise<unknown>) =>
          Promise.prototype.then.call(
            p,
            () => {},
            () => {},
          ),
      ],
      [
        "Promise.prototype.catch",
        (p: Promise<unknown>) => Promise.prototype.catch.call(p, () => {}),
      ],
      ["Promise.resolve", (p: Promise<unknown>) => Promise.resolve(p)],
    ] as const) {
      const p = makeHostile();
      try {
        attach(p);
        tries.push(`${name}: attached`);
      } catch {
        tries.push(`${name}: threw before attaching`);
      }
      // Clean up: the test, not the library, drops the getter and handles the promise.
      Object.defineProperty(p, "constructor", { value: Promise });
      p.catch(() => {});
    }
    expect(tries).toEqual([
      "Promise.prototype.then: threw before attaching",
      "Promise.prototype.catch: threw before attaching",
      "Promise.resolve: threw before attaching",
    ]);
  });

  it("FSM-10 AC1: no built-in attaches a handler to a promise subclass whose species getter throws", () => {
    let hostile = true;
    class Hostile<T> extends Promise<T> {
      static override get [Symbol.species](): PromiseConstructor {
        if (hostile) throw new Error("oops");
        return Promise;
      }
    }
    const p = Hostile.reject(new Error("guard"));
    const tries = [
      () => Promise.prototype.then.call(p, undefined, () => {}),
      () => Promise.prototype.catch.call(p, () => {}),
      () => Promise.prototype.finally.call(p, () => {}),
    ].map((attach) => {
      try {
        attach();
        return "attached";
      } catch {
        return "threw before attaching";
      }
    });
    expect(tries).toEqual(Array(3).fill("threw before attaching"));
    // Clean up: the test, not the library, lets the lookup pass and handles the promise.
    hostile = false;
    p.catch(() => {});
  });

  it("FSM-10 AC1: then cannot attach to a frozen promise whose species constructor throws or never calls its executor", () => {
    let hostile = true;
    class Throws {
      constructor() {
        throw new Error("boom");
      }
    }
    class Silent {}
    const makers = [Throws, Silent];
    const tries = makers.map((Maker) => {
      class P<T> extends Promise<T> {
        static override get [Symbol.species](): PromiseConstructor {
          return (hostile ? Maker : Promise) as unknown as PromiseConstructor;
        }
      }
      const p = Object.freeze(P.reject(new Error("guard")));
      expect(() => Object.defineProperty(p, "constructor", { value: Promise })).toThrow(TypeError);
      try {
        Promise.prototype.then.call(p, undefined, () => {});
        return { p, result: "attached" };
      } catch {
        return { p, result: "threw before attaching" };
      }
    });
    expect(tries.map((t) => t.result)).toEqual(Array(2).fill("threw before attaching"));
    // Clean up: the test, not the library, lets the species pass and handles the promises.
    hostile = false;
    for (const t of tries) t.p.catch(() => {});
  });

  it("FSM-10 AC1: no code can replace a non-configurable constructor getter that throws, so then cannot attach", () => {
    let hostile = true;
    const p = Promise.reject(new Error("guard"));
    Object.defineProperty(p, "constructor", {
      configurable: false,
      get: () => {
        if (hostile) throw new Error("oops");
        return Promise;
      },
    });
    expect(() => Object.defineProperty(p, "constructor", { value: Promise })).toThrow(TypeError);
    expect(() => Promise.prototype.then.call(p, undefined, () => {})).toThrow("oops");
    // Clean up: the test, not the library, lets the lookup pass and handles the promise.
    hostile = false;
    p.catch(() => {});
  });
});
