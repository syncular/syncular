import {
  type AnalyzedQuery,
  type QuerySyqlPlanBind,
  type QuerySyqlPublicInput,
  syqlInput,
} from './query';

type ValueInput = Extract<QuerySyqlPublicInput, { kind: 'value' }>;
type GroupInput = Extract<QuerySyqlPublicInput, { kind: 'group' }>;
type SortInput = Extract<QuerySyqlPublicInput, { kind: 'sort' }>;
type LimitInput = Extract<QuerySyqlPublicInput, { kind: 'limit' }>;

/** The target's own presence wrapper distinguishes absent from present NULL. */
export interface SyqlEmitControl {
  readonly name: string;
  readonly test: 'boolean' | 'presence' | 'optional';
}

export type SyqlEmitBind =
  | { kind: 'condition-active'; controls: SyqlEmitControl[] }
  | { kind: 'limit'; input: LimitInput }
  | {
      kind: 'group-member';
      input: GroupInput;
      member: GroupInput['members'][number];
    }
  | {
      kind: 'value';
      input: ValueInput;
      mode:
        | 'boolean-default'
        | 'required'
        | 'required-nullable'
        | 'presence'
        | 'optional';
    };

function activationControl(
  query: AnalyzedQuery,
  name: string,
): SyqlEmitControl {
  const input = syqlInput(query, name);
  if (input.kind === 'group') return { name: input.langName, test: 'optional' };
  if (input.kind === 'value') {
    return {
      name: input.langName,
      test:
        input.default === false
          ? 'boolean'
          : input.nullable
            ? 'presence'
            : 'optional',
    };
  }
  throw new Error(`${name} is not an activation control`);
}

function resolveBind(
  query: AnalyzedQuery,
  bind: QuerySyqlPlanBind,
): SyqlEmitBind {
  if (bind.kind === 'condition-active') {
    return {
      kind: bind.kind,
      controls: bind.controls.map((name) => activationControl(query, name)),
    };
  }
  const input = syqlInput(query, bind.input);
  if (bind.kind === 'group-member' && input.kind === 'group') {
    const member = input.members.find(
      (candidate) => candidate.name === bind.member,
    );
    if (member === undefined)
      throw new Error(`unknown group member ${bind.member}`);
    return { kind: bind.kind, input, member };
  }
  if (bind.kind === 'limit' && input.kind === 'limit')
    return { kind: bind.kind, input };
  if (bind.kind === 'value' && input.kind === 'value') {
    const mode =
      input.default === false
        ? 'boolean-default'
        : input.required
          ? input.nullable
            ? 'required-nullable'
            : 'required'
          : input.nullable
            ? 'presence'
            : 'optional';
    return { kind: bind.kind, input, mode };
  }
  throw new Error(`${bind.kind} bind/input mismatch`);
}

export function syqlDefaultSortProfile(
  sort: SortInput,
): SortInput['profiles'][number] {
  const profile = sort.profiles.find(
    (candidate) => candidate.name === sort.defaultProfile,
  );
  if (profile === undefined) throw new Error('missing default sort profile');
  return profile;
}

/** Resolve name references and dispatch order once for all query emitters. */
export function syqlEmitPlan(query: AnalyzedQuery) {
  const metadata = query.syql;
  if (metadata === undefined) throw new Error('missing SYQL metadata');
  const { inputs, plan } = metadata;
  const sort = inputs.find((input) => input.kind === 'sort');
  const limit = inputs.find((input) => input.kind === 'limit');
  const controls = plan.activationControls.map((name, index) => ({
    ...activationControl(query, name),
    bit: 2 ** index,
  }));
  const statements = plan.statements.map((statement) => ({
    ...statement,
    binds: statement.binds.map((bind) => resolveBind(query, bind)),
  }));
  const defaultStatement = statements.find(
    (statement) =>
      (statement.activationMask === undefined ||
        statement.activationMask === 0) &&
      (sort === undefined || statement.sortProfile === sort.defaultProfile),
  );
  return {
    inputs,
    sort,
    limit: limit && { ...limit, minSize: 1 },
    dispatch: {
      usesMask: plan.backend === 'variants',
      controls,
      profileCount: sort?.profiles.length ?? 1,
    },
    statements,
    defaultStatement,
  };
}

export function syqlStatementIndex(
  dispatch: ReturnType<typeof syqlEmitPlan>['dispatch'],
  sortIndex: string,
  mask: string,
): string {
  return dispatch.usesMask
    ? `${mask} * ${dispatch.profileCount} + ${sortIndex}`
    : sortIndex;
}
