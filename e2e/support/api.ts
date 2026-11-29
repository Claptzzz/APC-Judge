import type { APIRequestContext } from '@playwright/test';
import { expect } from '@playwright/test';
import type { TestUser } from './data.js';

/**
 * Atajos por GraphQL (a través del mismo nginx del front, `/graphql`) para preparar datos que
 * no son lo que la prueba quiere verificar: usuarios extra, submissions previas, etc.
 */

export interface Session {
  token: string;
  expiresAt: string;
  user: { id: string; username: string; email: string | null; role: string };
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

export async function graphql<T>(
  request: APIRequestContext,
  query: string,
  variables: Record<string, unknown> = {},
  token?: string,
): Promise<T> {
  const response = await request.post('/graphql', {
    data: { query, variables },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  expect(response.ok(), `HTTP ${response.status()} en /graphql`).toBe(true);
  const body = (await response.json()) as GraphQLResponse<T>;
  if (body.errors?.length || !body.data) {
    const detail = (body.errors ?? []).map((e) => `${e.extensions?.code}: ${e.message}`);
    throw new Error(`GraphQL falló: ${detail.join('; ') || 'sin data'}`);
  }
  return body.data;
}

const AUTH_FIELDS = 'token expiresAt user { id username email role }';

export async function registerViaApi(request: APIRequestContext, user: TestUser) {
  const data = await graphql<{ register: Session }>(
    request,
    `mutation ($input: RegisterInput!) { register(input: $input) { ${AUTH_FIELDS} } }`,
    { input: { username: user.username, email: user.email, password: user.password } },
  );
  return data.register;
}

export async function loginViaApi(
  request: APIRequestContext,
  usernameOrEmail: string,
  password: string,
) {
  const data = await graphql<{ login: Session }>(
    request,
    `mutation ($input: LoginInput!) { login(input: $input) { ${AUTH_FIELDS} } }`,
    { input: { usernameOrEmail, password } },
  );
  return data.login;
}

export async function problemIdBySlug(request: APIRequestContext, slug: string, token: string) {
  const data = await graphql<{ problem: { id: string } | null }>(
    request,
    `
      query ($slug: String!) {
        problem(slug: $slug) {
          id
        }
      }
    `,
    { slug },
    token,
  );
  if (!data.problem) throw new Error(`no existe el problema ${slug} (¿corriste pnpm stack:seed?)`);
  return data.problem.id;
}

export async function submitViaApi(
  request: APIRequestContext,
  token: string,
  input: { problemId: string; language: 'CPP17' | 'PYTHON3'; sourceCode: string },
) {
  const data = await graphql<{ submit: { id: string } }>(
    request,
    `
      mutation ($input: SubmitInput!) {
        submit(input: $input) {
          id
        }
      }
    `,
    { input },
    token,
  );
  return data.submit.id;
}

/** Espera (consultando cada 1 s) a que la submission tenga un veredicto final. */
export async function waitForVerdict(
  request: APIRequestContext,
  token: string,
  id: string,
  timeoutMs = 90_000,
): Promise<string> {
  let verdict = 'PENDING';
  await expect
    .poll(
      async () => {
        const data = await graphql<{ submission: { verdict: string } | null }>(
          request,
          `
            query ($id: ID!) {
              submission(id: $id) {
                verdict
              }
            }
          `,
          { id },
          token,
        );
        verdict = data.submission?.verdict ?? 'PENDING';
        return verdict;
      },
      { timeout: timeoutMs, intervals: [1_000] },
    )
    .not.toMatch(/^(PENDING|JUDGING)$/);
  return verdict;
}
