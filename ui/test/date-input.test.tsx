import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DateInput, Field } from "../src/components/Field.js";
import { s } from "../src/strings.js";

// jsdom has no layout, so the chevron's position and the picker are measured in a browser (the UI audit).

function Harness({ error }: { error?: string }) {
  const [value, setValue] = useState("");
  return (
    <Field label="Sunset date" error={error}>
      <DateInput min="2026-11-07" value={value} onChange={(e) => setValue(e.target.value)} />
    </Field>
  );
}

describe("DateInput", () => {
  it("renders one native date input with the label and min, and the hint only while it is empty", () => {
    const { container } = render(<Harness />);
    expect(container.querySelectorAll("input")).toHaveLength(1);
    const input = screen.getByLabelText("Sunset date");
    expect(input).toHaveAttribute("type", "date");
    expect(input).toHaveAttribute("min", "2026-11-07");
    expect(input).toHaveAttribute("data-empty");
    expect(screen.getByText(s.common.pickDate)).toBeInTheDocument();
    // The hint is not the label: it is not read, and it never takes a tap.
    expect(screen.getByText(s.common.pickDate)).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText(s.common.pickDate)).toHaveClass("pointer-events-none");

    fireEvent.change(input, { target: { value: "2026-12-31" } });
    expect(input).toHaveValue("2026-12-31");
    expect(input).not.toHaveAttribute("data-empty");
    expect(screen.queryByText(s.common.pickDate)).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByText(s.common.pickDate)).toBeInTheDocument();
  });

  it("draws the chevron of a select, out of the way of a tap, and marks an error as invalid", () => {
    const { container } = render(<Harness error="Pick a day after today." />);
    expect(screen.getByLabelText("Sunset date")).toHaveAttribute("aria-invalid", "true");
    const icon = container.querySelector(".date-input-icon > span");
    expect(icon).toHaveClass("pointer-events-none", "right-3.25");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon?.querySelector("svg")).not.toBeNull();
  });
});
