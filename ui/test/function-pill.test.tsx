import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PreferenceDefinition } from "../src/api.js";
import { FunctionPill } from "../src/components/FunctionPill.js";
import { s } from "../src/strings.js";

const plain = { type: "string", nullable: false, default: "a" } as PreferenceDefinition;
const withFunctions = (functions: NonNullable<PreferenceDefinition["functions"]>) => ({ ...plain, functions }) as PreferenceDefinition;
const code = "async function run(ctx) { return []; }";

describe("FunctionPill", () => {
  it("shows nothing for a preference without a function", () => {
    const { container } = render(<FunctionPill def={plain} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names which function a preference has", () => {
    const { rerender } = render(<FunctionPill def={withFunctions({ options: { source: code, fallback: [] } })} />);
    expect(screen.getByText(s.functions.pill)).toHaveAttribute("title", s.functions.pillTitle.options);
    rerender(<FunctionPill def={withFunctions({ default: { source: code } })} />);
    expect(screen.getByText(s.functions.pill)).toHaveAttribute("title", s.functions.pillTitle.default);
    rerender(<FunctionPill def={withFunctions({ options: { source: code, fallback: [] }, default: { source: code } })} />);
    expect(screen.getByText(s.functions.pill)).toHaveAttribute("title", s.functions.pillTitle.both);
  });
});
