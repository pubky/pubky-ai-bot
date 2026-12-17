import { type Argument, type Expression, parseSync, Visitor } from "oxc-parser";

// Include type-only references and re-exports. The visitor also decodes escaped
// specifiers without treating import-like text in comments and strings as code.
export function importSpecs(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);

  const specs: string[] = [];
  const loaders = new Set(["require"]);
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
    ImportDeclaration: (node) => specs.push(node.source.value),
    ExportAllDeclaration: (node) => specs.push(node.source.value),
    ExportNamedDeclaration(node) {
      if (node.source) specs.push(node.source.value);
    },
    TSImportType: (node) => specs.push(node.source.value),
    TSExternalModuleReference: (node) => specs.push(node.expression.value),
    ImportExpression: (node) => addLiteral(node.source, node.start),
    // Jeb resolves sharp for its worker through createRequire(import.meta.url).
    VariableDeclarator({ id, init }) {
      if (
        id.type === "Identifier" &&
        init?.type === "CallExpression" &&
        init.callee.type === "Identifier" &&
        init.callee.name === "createRequire"
      ) {
        loaders.add(id.name);
      }
    },
    CallExpression({ callee, arguments: args, start }) {
      const loader =
        callee.type === "MemberExpression" && !callee.computed && callee.property.name === "resolve"
          ? callee.object
          : callee;
      if (loader.type === "Identifier" && loaders.has(loader.name)) addLiteral(args[0], start);
    },
  }).visit(parsed.program);
  return specs;
}
