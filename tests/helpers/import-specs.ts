import { type Argument, type Expression, parseSync, Visitor } from "oxc-parser";

// Include type-only references and re-exports. The visitor also decodes escaped
// specifiers without treating import-like text in comments and strings as code.
export function importSpecs(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);

  const specs: string[] = [];
  const loaders = new Set(["require"]);
  const factories = new Set(["createRequire"]);

  function isLoader(expr: Expression): boolean {
    if (expr.type === "Identifier") return loaders.has(expr.name);
    if (expr.type === "CallExpression") {
      const { callee } = expr;
      return callee.type === "Identifier"
        ? factories.has(callee.name)
        : callee.type === "MemberExpression" && !callee.computed && callee.property.name === "createRequire";
    }
    if (expr.type !== "MemberExpression" || expr.computed) return false;
    const { object, property } = expr;
    if (property.name === "require") return object.type === "Identifier" && object.name === "module";
    return (
      property.name === "resolve" &&
      ((object.type === "MetaProperty" && object.meta.name === "import") || isLoader(object))
    );
  }

  function addLiteral(source: Expression | Argument | undefined, start: number) {
    if (source?.type === "Literal" && typeof source.value === "string") {
      specs.push(source.value);
    } else if (source?.type === "TemplateLiteral" && source.expressions.length === 0) {
      specs.push(source.quasis[0].value.cooked ?? source.quasis[0].value.raw);
    } else {
      throw new Error(`Cannot follow computed import in ${file} at offset ${start}`);
    }
  }

  new Visitor({
    ImportDeclaration(node) {
      specs.push(node.source.value);
      if (node.source.value !== "node:module" && node.source.value !== "module") return;
      for (const spec of node.specifiers) {
        if (spec.type !== "ImportSpecifier") continue;
        const name = spec.imported.type === "Literal" ? spec.imported.value : spec.imported.name;
        if (name === "createRequire") factories.add(spec.local.name);
      }
    },
    ExportAllDeclaration: (node) => specs.push(node.source.value),
    ExportNamedDeclaration(node) {
      if (node.source) specs.push(node.source.value);
    },
    TSImportType: (node) => specs.push(node.source.value),
    TSExternalModuleReference: (node) => specs.push(node.expression.value),
    ImportExpression: (node) => addLiteral(node.source, node.start),
    VariableDeclarator({ id, init }) {
      if (id.type === "Identifier" && init && isLoader(init)) loaders.add(id.name);
    },
    CallExpression({ callee, arguments: args, start }) {
      if (isLoader(callee)) addLiteral(args[0], start);
    },
  }).visit(parsed.program);
  return specs;
}
