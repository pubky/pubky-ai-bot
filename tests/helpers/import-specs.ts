import {
  type Argument,
  type ArrowFunctionExpression,
  type AssignmentTargetMaybeDefault,
  type AssignmentTargetRest,
  type Expression,
  type Function as FunctionNode,
  type ParamPattern,
  type PropertyKey,
  parseSync,
  Visitor,
} from "oxc-parser";

type Kind = "loader" | "resolver" | "factory" | "module" | "global" | "meta" | undefined;

class Scope {
  readonly names = new Map<string, Kind>();
  readonly varScope: Scope;
  readonly parent?: Scope;

  constructor(parent?: Scope, isFunction = false) {
    this.parent = parent;
    this.varScope = isFunction ? this : (parent?.varScope ?? this);
  }

  owner(name: string): Scope | undefined {
    return this.names.has(name) ? this : this.parent?.owner(name);
  }
}

function literal(expr: Argument | PropertyKey | undefined): string | undefined {
  if (expr?.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr?.type === "TemplateLiteral" && !expr.expressions.length) {
    return expr.quasis[0].value.cooked ?? expr.quasis[0].value.raw;
  }
}

function key(expr: PropertyKey, computed: boolean) {
  return !computed && expr.type === "Identifier" ? expr.name : literal(expr);
}

function member(object: Kind, name: string | undefined): Kind {
  if (name === "createRequire" && object === "module") return "factory";
  if (name === "require" && (object === "module" || object === "global")) return "loader";
  if (name === "resolve" && (object === "loader" || object === "meta")) return "resolver";
  if (name === "main" && object === "loader") return "module";
  if ((name === "default" || name === "Module") && object === "module") return "module";
}

function isModule(name: string | undefined) {
  return name === "module" || name === "node:module";
}

function kind(expr: Expression, scope: Scope): Kind {
  switch (expr.type) {
    case "Identifier":
      return scope.owner(expr.name)?.names.get(expr.name);
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
    case "TSInstantiationExpression":
    case "ChainExpression":
      return kind(expr.expression, scope);
    case "AwaitExpression":
      return kind(expr.argument, scope);
    case "AssignmentExpression":
      return expr.operator === "=" ? kind(expr.right, scope) : undefined;
    case "MetaProperty":
      return expr.meta.name === "import" ? "meta" : undefined;
    case "MemberExpression":
      return member(kind(expr.object, scope), key(expr.property, expr.computed));
    case "ImportExpression":
      return isModule(literal(expr.source)) ? "module" : undefined;
    case "CallExpression": {
      const callee = kind(expr.callee, scope);
      if (callee === "factory") return "loader";
      if (callee === "loader" && isModule(literal(expr.arguments[0]))) return "module";
    }
  }
}

// Resolve aliases after collecting declarations. A function can capture a loader
// declared later, and a local declaration shadows outer names throughout its scope.
export function importSpecs(file: string, source: string): string[] {
  const parsed = parseSync(file, source, { preserveParens: false });
  if (parsed.errors.length) throw new Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);

  const globals = new Scope();
  globals.names.set("require", "loader");
  globals.names.set("createRequire", "factory");
  globals.names.set("module", "module");
  globals.names.set("globalThis", "global");
  let scope = new Scope(globals, true);
  const aliases: (() => boolean)[] = [];
  const imports: (() => string | undefined)[] = [];

  type Pattern = ParamPattern | AssignmentTargetMaybeDefault | AssignmentTargetRest;
  function bind(pattern: Pattern, target: Scope | undefined, value?: () => Kind) {
    const here = scope;
    switch (pattern.type) {
      case "Identifier": {
        const name = pattern.name;
        target?.names.set(name, undefined);
        if (value) {
          aliases.push(() => {
            const owner = target ?? here.owner(name);
            if (!owner || owner.names.get(name)) return false;
            const resolved = value();
            if (!resolved) return false;
            owner.names.set(name, resolved);
            return true;
          });
        }
        break;
      }
      case "ObjectPattern":
        for (const prop of pattern.properties) {
          if (prop.type === "RestElement") bind(prop.argument, target);
          else bind(prop.value, target, () => member(value?.(), key(prop.key, prop.computed)));
        }
        break;
      case "ArrayPattern":
        for (const item of pattern.elements) if (item) bind(item, target);
        break;
      case "AssignmentPattern":
        bind(pattern.left, target, () => value?.() ?? kind(pattern.right, here));
        break;
      case "RestElement":
        bind(pattern.argument, target);
        break;
      case "TSParameterProperty":
        bind(pattern.parameter, target);
    }
  }

  function enterVarScope() {
    scope = new Scope(scope, true);
  }
  function enterFunction(node: FunctionNode | ArrowFunctionExpression) {
    if (node.type === "FunctionDeclaration" && node.id) bind(node.id, scope);
    enterVarScope();
    if (node.type === "FunctionExpression" && node.id) bind(node.id, scope);
    for (const param of node.params) bind(param, scope);
  }
  function enterBlock() {
    scope = new Scope(scope);
  }
  function leave() {
    scope = scope.parent!;
  }
  function spec(expr: Argument | undefined, start: number) {
    const name = literal(expr);
    if (name === undefined) throw new Error(`Cannot follow computed import in ${file} at offset ${start}`);
    return name;
  }

  new Visitor({
    FunctionDeclaration: enterFunction,
    "FunctionDeclaration:exit": leave,
    FunctionExpression: enterFunction,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: enterFunction,
    "ArrowFunctionExpression:exit": leave,
    StaticBlock: enterVarScope,
    "StaticBlock:exit": leave,
    TSModuleBlock: enterVarScope,
    "TSModuleBlock:exit": leave,
    BlockStatement: enterBlock,
    "BlockStatement:exit": leave,
    SwitchStatement: enterBlock,
    "SwitchStatement:exit": leave,
    ForStatement: enterBlock,
    "ForStatement:exit": leave,
    ForOfStatement: enterBlock,
    "ForOfStatement:exit": leave,
    ForInStatement: enterBlock,
    "ForInStatement:exit": leave,
    CatchClause({ param }) {
      enterBlock();
      if (param) bind(param, scope);
    },
    "CatchClause:exit": leave,
    ClassDeclaration({ id }) {
      if (id) bind(id, scope);
    },
    ClassExpression({ id }) {
      enterBlock();
      if (id) bind(id, scope);
    },
    "ClassExpression:exit": leave,
    ImportDeclaration(node) {
      imports.push(() => node.source.value);
      if (node.importKind === "type") return;
      for (const item of node.specifiers) {
        if (item.type === "ImportSpecifier" && item.importKind === "type") continue;
        let imported: Kind;
        if (isModule(node.source.value)) {
          if (item.type !== "ImportSpecifier") imported = "module";
          else imported = member("module", key(item.imported, false));
        }
        scope.names.set(item.local.name, imported);
      }
    },
    TSImportEqualsDeclaration({ id, moduleReference, importKind }) {
      if (importKind === "type") return;
      const builtin =
        moduleReference.type === "TSExternalModuleReference" && isModule(moduleReference.expression.value);
      scope.names.set(id.name, builtin ? "module" : undefined);
    },
    ExportAllDeclaration: (node) => imports.push(() => node.source.value),
    ExportNamedDeclaration: (node) => imports.push(() => node.source?.value),
    TSImportType: (node) => imports.push(() => node.source.value),
    TSExternalModuleReference: (node) => imports.push(() => node.expression.value),
    ImportExpression: (node) => imports.push(() => spec(node.source, node.start)),
    VariableDeclaration(node) {
      const here = scope;
      for (const { id, init } of node.declarations) {
        bind(id, node.kind === "var" ? scope.varScope : scope, init ? () => kind(init, here) : undefined);
      }
    },
    AssignmentExpression({ left, operator, right }) {
      const here = scope;
      if (operator === "=") bind(left, undefined, () => kind(right, here));
    },
    CallExpression({ callee, arguments: args, start }) {
      const here = scope;
      imports.push(() => {
        const caller = kind(callee, here);
        if (caller === "loader" || caller === "resolver") return spec(args[0], start);
      });
    },
  }).visit(parsed.program);

  // Each successful pass fills at least one previously unknown binding. Cycles stop naturally.
  let changed: boolean;
  do {
    changed = false;
    for (const resolve of aliases) if (resolve()) changed = true;
  } while (changed);
  return imports.map((read) => read()).filter((name) => name !== undefined);
}
