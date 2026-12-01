import ts from 'typescript';

export class ItemAuthoringError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function decodeJson(bytes: Uint8Array, file: string) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ItemAuthoringError(1, `ITEM_JSON_INVALID ${file}: требуется UTF-8`);
  }
}

export function jsonDocument(text: string, file: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = (error as Error).message;
    const match = /line (\d+) column (\d+)/.exec(message);
    const lines = text.split(/\r\n|\n|\r/);
    const line = match?.[1] ?? lines.length;
    const column = match?.[2] ?? lines.at(-1)!.length + 1;
    throw new ItemAuthoringError(
      1,
      `ITEM_JSON_INVALID ${file}:${line}:${column}: синтаксическая ошибка JSON`,
    );
  }

  const source = ts.parseJsonText(file, text);
  const root = source.statements[0].expression;
  const duplicates: string[] = [];
  function visit(node: ts.Expression, path: string[]) {
    if (ts.isObjectLiteralExpression(node)) {
      const keys = new Set<string>();
      for (const property of node.properties) {
        // JSON.parse already verified the grammar of property assignments.
        const { name, initializer } = property as ts.PropertyAssignment;
        const key = (name as ts.StringLiteral).text;
        const child = [...path, key];
        if (keys.has(key)) {
          const { line, character } = source.getLineAndCharacterOfPosition(name.getStart(source));
          duplicates.push(
            `ITEM_DUPLICATE_KEY ${child.join('.')}: повторный ключ (${file}:${line + 1}:${character + 1})`,
          );
        }
        keys.add(key);
        visit(initializer, child);
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((element, index) => visit(element, [...path, String(index)]));
    }
  }
  visit(root, []);
  return { value, source, root, duplicates };
}

export function jsonField(node: ts.Node, key: string): ts.Expression | undefined {
  if (!ts.isObjectLiteralExpression(node)) return;
  return node.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) &&
      ts.isStringLiteral(property.name) &&
      property.name.text === key,
  )?.initializer;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
