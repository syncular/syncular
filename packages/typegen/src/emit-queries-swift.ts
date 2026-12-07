/**
 * Swift named-query emitter: analyzed queries → a standalone
 * `Syncular.queries.swift` file. Per query `q` it emits:
 *
 * - `struct QRow` + `init?(row:)` — the projection's OWN typed row (decoded
 *   through the shared row helpers already in `Syncular.generated.swift`),
 * - `enum <EnumName>Queries { static func q(client:params) -> [QRow] }` —
 *   runs the query over the wrapper's positional `query(_:params:)`, binding
 *   the named params in positional order,
 * - `static let qTables` — the table-dependency set.
 *
 * It reuses the generated schema file's `SyncularSchemaRow` helpers (bool /
 * bytes decode). Header carries the IR hash for byte-exact `--check`.
 */
import type { IrColumnType } from './ir';
import { snakeToCamel, stringLiteral, typeName } from './naming';
import { type AnalyzedQuery, type QueryColumn } from './query';
import {
  type SyqlEmitBind,
  type SyqlEmitControl,
  syqlEmitPlan,
  syqlStatementIndex,
  syqlDefaultSortProfile,
} from './syql-emit-plan';

const SWIFT_TYPE: Readonly<Record<IrColumnType, string>> = {
  string: 'String',
  integer: 'Int',
  float: 'Double',
  boolean: 'Bool',
  json: 'String',
  bytes: '[UInt8]',
  blob_ref: 'String',
  crdt: '[UInt8]',
};
const SYQL_SWIFT_TYPE: Readonly<Record<IrColumnType, string>> = {
  ...SWIFT_TYPE,
  integer: 'Int64',
};

const quote = (value: string) => stringLiteral(value, 'swift');

function rowAccessor(column: QueryColumn): string {
  const key = `row[${quote(column.langName)}]`;
  switch (column.type) {
    case 'string':
    case 'json':
    case 'blob_ref':
      return `${key}?.stringValue`;
    case 'integer':
      return `${key}?.numberValue.flatMap({ Int(exactly: $0) })`;
    case 'float':
      return `${key}?.numberValue`;
    case 'boolean':
      return `SyncularSchemaRow.bool(${key})`;
    case 'bytes':
    case 'crdt':
      return `SyncularSchemaRow.bytes(${key})`;
  }
}

function paramValue(type: IrColumnType, name: string): string {
  switch (type) {
    case 'integer':
    case 'float':
      return `.number(Double(${name}))`;
    case 'boolean':
      return `.bool(${name})`;
    case 'bytes':
    case 'crdt':
      return `SyncularSchemaQueryBind.bytes(${name})`;
    default:
      return `.string(${name})`;
  }
}

/** Bind for a §4 OPTIONAL param: `nil` rides as JSON null (the §7
 * neutralization guards make it a no-op). */
function optionalParamValue(type: IrColumnType, name: string): string {
  switch (type) {
    case 'integer':
      return `${name}.map { JSONValue.number(Double($0)) } ?? .null`;
    case 'float':
      return `${name}.map { JSONValue.number($0) } ?? .null`;
    case 'boolean':
      return `${name}.map { JSONValue.bool($0) } ?? .null`;
    case 'bytes':
    case 'crdt':
      return `${name}.map { SyncularSchemaQueryBind.bytes($0) } ?? .null`;
    default:
      return `${name}.map { JSONValue.string($0) } ?? .null`;
  }
}

function syqlSwiftType(type: IrColumnType, nullable: boolean): string {
  return `${SYQL_SWIFT_TYPE[type]}${nullable ? '?' : ''}`;
}

function syqlControlActive(control: SyqlEmitControl): string {
  const access = snakeToCamel(control.name);
  if (control.test === 'boolean') return access;
  if (control.test === 'presence') return `${access}.isPresent`;
  return `${access} != nil`;
}

function syqlNullablePresenceBind(type: IrColumnType, access: string): string {
  return `{ () -> JSONValue in switch ${access} { case .absent: return .null; case .present(let value): return ${optionalParamValue(type, 'value')} } }()`;
}

function syqlBindExpr(bind: SyqlEmitBind): string {
  if (bind.kind === 'condition-active') {
    const active = bind.controls
      .map((control) => syqlControlActive(control))
      .join(' && ');
    return `.bool(${active})`;
  }
  const { input } = bind;
  const access = snakeToCamel(input.langName);
  if (bind.kind === 'limit')
    return `.number(Double(effective${typeName(access)}))`;
  if (bind.kind === 'group-member') {
    const { member } = bind;
    const memberName = snakeToCamel(member.langName);
    const present = member.nullable
      ? optionalParamValue(member.type, `value.${memberName}`)
      : paramValue(member.type, `value.${memberName}`);
    return `${access}.map { value in ${present} } ?? .null`;
  }
  const { type } = bind.input;
  if (bind.mode === 'boolean-default' || bind.mode === 'required')
    return paramValue(type, access);
  return bind.mode === 'presence'
    ? syqlNullablePresenceBind(type, access)
    : optionalParamValue(type, access);
}

function emitSyqlSwiftTypes(query: AnalyzedQuery): string[] {
  const lines: string[] = [];
  for (const input of query.syql?.inputs ?? []) {
    if (input.kind === 'group') {
      const name = `${typeName(query.name)}${typeName(input.langName)}`;
      lines.push(`public struct ${name}: Sendable {`);
      for (const member of input.members) {
        lines.push(
          `    public let ${snakeToCamel(member.langName)}: ${syqlSwiftType(member.type, member.nullable)}`,
        );
      }
      const args = input.members
        .map(
          (member) =>
            `${snakeToCamel(member.langName)}: ${syqlSwiftType(member.type, member.nullable)}`,
        )
        .join(', ');
      lines.push(`    public init(${args}) {`);
      for (const member of input.members) {
        const name = snakeToCamel(member.langName);
        lines.push(`        self.${name} = ${name}`);
      }
      lines.push('    }', '}', '');
    } else if (input.kind === 'sort') {
      const name = `${typeName(query.name)}${typeName(input.langName)}`;
      lines.push(`public enum ${name}: Int, Sendable {`);
      input.profiles.forEach((profile, index) => {
        lines.push(`    case ${snakeToCamel(profile.langName)} = ${index}`);
      });
      lines.push('}', '');
    }
  }
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function emitQueryRows(query: AnalyzedQuery, queryArguments: string): string[] {
  const Row = `${typeName(query.name)}Row`;
  return [
    `        return try client.query(${queryArguments}).map { row in`,
    '            guard case let .object(fields) = row,',
    `                  let decoded = ${Row}(row: fields) else {`,
    `                throw SyncularError(code: "client.query_result_decode_failed", message: "Invalid query result row", details: .object(["query": .string(${quote(query.name)})]))`,
    '            }',
    '            return decoded',
    '        }',
  ];
}

function emitSyqlSwiftRunner(query: AnalyzedQuery): string[] {
  const plan = syqlEmitPlan(query);
  const Row = `${typeName(query.name)}Row`;
  const lines: string[] = [];
  lines.push(
    `    public static let ${query.name}Tables = [${query.tables.map(quote).join(', ')}]`,
    '',
    `    /// Run the ${query.name} revision-1 SYQL query.`,
  );
  const args = ['client: SyncularClient'];
  for (const input of plan.inputs) {
    const name = snakeToCamel(input.langName);
    if (input.kind === 'value') {
      const type = syqlSwiftType(input.type, input.nullable);
      if (input.required) args.push(`${name}: ${type}`);
      else if (input.default === false) args.push(`${name}: Bool = false`);
      else if (input.nullable)
        args.push(`${name}: SyncularQueryPresence<${type}> = .absent`);
      else args.push(`${name}: ${type}? = nil`);
    } else if (input.kind === 'group') {
      args.push(
        `${name}: ${typeName(query.name)}${typeName(input.langName)}? = nil`,
      );
    } else if (input.kind === 'sort') {
      const defaultCase = syqlDefaultSortProfile(input).langName;
      args.push(
        `${name}: ${typeName(query.name)}${typeName(input.langName)} = .${snakeToCamel(defaultCase)}`,
      );
    } else {
      args.push(`${name}: Int? = nil`);
    }
  }
  lines.push(
    `    public static func ${query.name}(${args.join(', ')}) throws -> [${Row}] {`,
  );
  const page = plan.limit;
  if (page !== undefined) {
    const name = snakeToCamel(page.langName);
    lines.push(
      `        let effective${typeName(name)} = ${name} ?? ${page.defaultSize}`,
      `        guard effective${typeName(name)} >= ${page.minSize} && effective${typeName(name)} <= ${page.maxSize} else {`,
      `            throw SyncularQueryInputError(code: "SYQL_RUNTIME_INVALID_LIMIT", message: ${quote(`${query.name}: invalid limit`)})`,
      '        }',
    );
  }
  if (plan.dispatch.usesMask) {
    lines.push(
      `        ${plan.dispatch.controls.length === 0 ? 'let' : 'var'} activationMask = 0`,
    );
    plan.dispatch.controls.forEach((control) => {
      lines.push(
        `        if ${syqlControlActive(control)} { activationMask |= ${control.bit} }`,
      );
    });
  }
  const sort = plan.sort;
  const sortIndex =
    sort !== undefined ? `${snakeToCamel(sort.langName)}.rawValue` : '0';
  const index = syqlStatementIndex(plan.dispatch, sortIndex, 'activationMask');
  lines.push(
    `        let statementIndex = ${index}`,
    '        let selected: (String, [JSONValue])',
    '        switch statementIndex {',
  );
  plan.statements.forEach((statement, statementIndex) => {
    const binds = statement.binds.map((bind) => syqlBindExpr(bind)).join(', ');
    lines.push(
      `        case ${statementIndex}: selected = (${quote(statement.positionalSql)}, [${binds}])`,
    );
  });
  lines.push(
    '        default: preconditionFailure("invalid generated SYQL statement index")',
    '        }',
    ...emitQueryRows(query, 'selected.0, params: selected.1'),
    '    }',
  );
  return lines;
}

function emitRowStruct(query: AnalyzedQuery): string[] {
  const Row = `${typeName(query.name)}Row`;
  const lines: string[] = [];
  lines.push(`/// One row of the ${query.name} query (its projection).`);
  lines.push(`public struct ${Row}: Sendable, Equatable {`);
  for (const column of query.columns) {
    const opt = column.nullable ? '?' : '';
    lines.push(
      `    public let ${snakeToCamel(column.langName)}: ${SWIFT_TYPE[column.type]}${opt}`,
    );
  }
  lines.push('');
  lines.push('    public init?(row: [String: JSONValue]) {');
  for (const column of query.columns) {
    const name = snakeToCamel(column.langName);
    const accessor = rowAccessor(column);
    if (column.nullable) {
      lines.push(
        `        let ${name} = ${accessor}`,
        `        if ${name} == nil, let value = row[${quote(column.langName)}], value != .null { return nil }`,
        `        self.${name} = ${name}`,
      );
    } else {
      lines.push(`        guard let ${name} = ${accessor} else { return nil }`);
      lines.push(`        self.${name} = ${name}`);
    }
  }
  lines.push('    }');
  lines.push('}');
  return lines;
}

function emitRunner(query: AnalyzedQuery): string[] {
  if (query.syql !== undefined) return emitSyqlSwiftRunner(query);
  const Row = `${typeName(query.name)}Row`;
  const lines: string[] = [];
  lines.push(
    `    public static let ${query.name}Tables = [${query.tables.map(quote).join(', ')}]`,
  );
  lines.push(
    `    private static let ${query.name}Sql = ${quote(query.positionalSql)}`,
  );
  lines.push('');
  lines.push(`    /// Run the ${query.name} named query (SELECT-only).`);
  const args: string[] = [];
  for (const p of query.params) {
    const name = snakeToCamel(p.langName);
    args.push(`${name}: ${SWIFT_TYPE[p.type]}`);
  }
  const signature =
    args.length > 0
      ? `client: SyncularClient, ${args.join(', ')}`
      : 'client: SyncularClient';
  lines.push(
    `    public static func ${query.name}(${signature}) throws -> [${Row}] {`,
  );
  const sqlRef = `${query.name}Sql`;
  if (query.params.length > 0) {
    const binds = query.params
      .map((p) => {
        const name = snakeToCamel(p.langName);
        return paramValue(p.type, name);
      })
      .join(', ');
    lines.push(`        let params: [JSONValue] = [${binds}]`);
  }
  lines.push(
    ...emitQueryRows(
      query,
      query.params.length > 0 ? `${sqlRef}, params: params` : sqlRef,
    ),
  );
  lines.push('    }');
  return lines;
}

export function emitQueriesSwiftModule(
  analyzed: readonly AnalyzedQuery[],
  hash: string,
  irVersion: number,
  enumName: string,
): string {
  // Swift has no authority read; authority queries emit nothing here.
  const queries = analyzed.filter(
    (query) => query.syql?.authority === undefined,
  );
  const parts: string[] = [];
  parts.push(
    [
      '// Generated by @syncular/typegen — DO NOT EDIT.',
      `// irVersion: ${irVersion}`,
      `// irHash: ${hash}`,
      '',
      'import Foundation',
      'import Syncular',
    ].join('\n'),
  );

  if (queries.some((query) => query.syql !== undefined)) {
    parts.push(
      [
        'public enum SyncularQueryPresence<Value: Sendable>: Sendable {',
        '    case absent',
        '    case present(Value)',
        '',
        '    public var isPresent: Bool {',
        '        if case .present = self { return true }',
        '        return false',
        '    }',
        '}',
        '',
        'public struct SyncularQueryInputError: Error, Sendable {',
        '    public let code: String',
        '    public let message: String',
        '    public init(code: String, message: String) {',
        '        self.code = code',
        '        self.message = message',
        '    }',
        '}',
      ].join('\n'),
    );
  }

  parts.push(
    [
      '/// Param-bind helpers shared by the generated query runners.',
      'enum SyncularSchemaQueryBind {',
      '    static func bytes(_ value: [UInt8]) -> JSONValue {',
      '        let hex = value.map { String(format: "%02x", $0) }.joined()',
      '        return .object(["$bytes": .string(hex)])',
      '    }',
      '}',
    ].join('\n'),
  );

  for (const query of queries) {
    const syqlTypes = emitSyqlSwiftTypes(query);
    if (syqlTypes.length > 0) parts.push(syqlTypes.join('\n'));
    parts.push(emitRowStruct(query).join('\n'));
  }

  const enumLines: string[] = [];
  enumLines.push('/// Typed named queries (the sqlc/SQLDelight tier).');
  enumLines.push(`public enum ${enumName}Queries {`);
  enumLines.push(queries.map((q) => emitRunner(q).join('\n')).join('\n\n'));
  enumLines.push('}');
  parts.push(enumLines.join('\n'));

  return `${parts.join('\n\n')}\n`;
}
