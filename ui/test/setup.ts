import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// Two costs grow with the load on the machine, and a test that waits for them with the default limits fails when
// the whole workspace tests in parallel.
//
// 1. App.tsx loads each screen with React.lazy. The first render of a screen imports and transforms its code, which
//    on a busy machine takes longer than the 1 s that a findBy waits. Import every screen here, before any test, so
//    a render finds the code in the module cache. A top-level await has no time limit of its own, and a new screen is
//    included without an edit here.
await Promise.all(Object.values(import.meta.glob("../src/screens/*.tsx")).map((load) => load()));

// 2. What is left is jsdom, React and user-event on a starved CPU. findBy and waitFor already end the moment their
//    condition holds, so a longer limit costs a passing test nothing. Keep it under the test limit in vite.config.ts,
//    so a wait that fails says what it waited for, not "Test timed out".
configure({ asyncUtilTimeout: 10_000 });

afterEach(() => {
  cleanup();
});
