import { buildApi } from "../../src/api.js";

/** Builds the API with inert dependencies, just far enough to render the spec. */
export async function generateSpec(): Promise<any> {
  const inert = { metrics: {}, live: { on() {}, off() {} } };
  const app = buildApi({ pool: {} as never, provider: {} as never, indexer: inert as never });
  await app.ready();
  const spec = app.swagger();
  await app.close();
  return spec;
}

/** The JSON schema a path documents for a status code, ready for a validator. */
export function responseSchema(spec: any, path: string, status = "200"): object {
  const s = spec.paths[path]?.get?.responses?.[status]?.content?.["application/json"]?.schema;
  if (!s) throw new Error(`no JSON response schema for ${status} ${path}`);
  return s;
}
