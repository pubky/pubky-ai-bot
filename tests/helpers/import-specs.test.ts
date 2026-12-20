import { describe, expect, it } from "vitest";
import { importSpecs } from "./import-specs.js";

const scan = (source: string) => importSpecs("loader.ts", source);

describe("loader bindings", () => {
  it("resolves captured bindings declared after a function without leaking across sibling scopes", () => {
    const source = `
      function use() { later("captured"); }
      function sibling(later) { later(name); }
      const later = require;
      { const inner = later; inner("local"); }
      inner(name);
      { later(name); const later = other; }
      later("outer");
    `;
    expect(scan(source)).toEqual(["captured", "local", "outer"]);
  });

  it("respects parameter, import, catch, loop, class and function-scoped var shadowing", () => {
    const source = `
      import { createRequire } from "./helpers.js";
      helpers.createRequire(url)(name);
      createRequire(url)(name);
      const f = ({require}, module, globalThis) => {
        require(name); module.require(name); globalThis.require(name);
      };
      function g() { if (ok) { var require = other; } require(name); }
      function h() { require(name); function require() {} }
      try {} catch (require) { require(name); }
      for (const require of list) require(name);
      { class module {} module.require(name); }
      class A { static { var require = other; require(name); } }
      namespace Helpers { const load = require; load("inside"); }
      load(name);
      require("unshadowed");
    `;
    expect(scan(source)).toEqual(["./helpers.js", "inside", "unshadowed"]);
  });

  it("follows factory aliases, assignments and destructuring from Node module imports", () => {
    const source = `
      import * as builtin from "node:module";
      const {createRequire: factory} = builtin;
      const make = factory;
      let load;
      function f() { load("assigned"); }
      load = make(import.meta.url);
      const {resolve: locate} = load;
      locate("resolved");
      const {createRequire: common} = require("module");
      common(url)("cjs");
      let alias;
      ({createRequire: alias} = builtin);
      alias(url)("destructured");
      const cycle = other;
      const other = cycle;
      cycle(name);
    `;
    expect(scan(source)).toEqual(["node:module", "assigned", "resolved", "module", "cjs", "destructured"]);
  });

  it("resolves a later import and chained assignments while preserving the order of references", () => {
    const source = `
      function read() { first("one"); second("two"); }
      let first, second;
      first = second = make(import.meta.url);
      import { createRequire as make } from "module";
      function f(make) { make(url)(name); }
    `;
    expect(scan(source)).toEqual(["one", "two", "module"]);
  });

  it("follows static bracket access, globals, parenthesized and TypeScript-wrapped loaders", () => {
    const source = `
      module["createRequire"](url)["resolve"]("a");
      require["resolve"]("b");
      (require)("c");
      (require as any)("d");
      (require!)("e");
      globalThis.require("f");
      require.main.require("g");
      import.meta["resolve"]("h");
      module["require"]("i");
    `;
    expect(scan(source)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
  });

  it.each([
    'const {createRequire: make} = require("node:module"); make(url)(name)',
    'function f() { read(name); } const read = require["resolve"];',
    'globalThis["require"](name)',
    "require.main.require(name)",
    "(require as any)(name)",
  ])("rejects computed specifiers through %s", (source) => {
    expect(() => scan(source)).toThrow("Cannot follow computed import");
  });
});
