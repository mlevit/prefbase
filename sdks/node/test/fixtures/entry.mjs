// Run by entry.test.ts as a child process. See entry.cjs.
import * as sdk from "prefbase";

const resolved = import.meta.resolve("prefbase");

const fetch = () =>
  Promise.resolve(
    new Response(JSON.stringify({ values: { a: 1 }, sources: { a: "user" }, meta: {}, revision: 7 }), {
      status: 200,
      headers: { "Content-Type": "application/json", ETag: '"e"' },
    }),
  );

const state = await sdk
  .createPrefbase({ url: "http://127.0.0.1:1", token: "pbp_entry", project: "demo", fetch })
  .user("u1")
  .segment("s")
  .get();

const error = new sdk.PrefbaseError({ message: "refused", status: 422, code: "invalid_type" });
console.log(
  JSON.stringify({
    format: "esm",
    resolved,
    exports: Object.keys(sdk).sort(),
    state,
    errorIsError: error instanceof Error && error instanceof sdk.PrefbaseError,
  }),
);
