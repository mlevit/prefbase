import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";
import { applyTheme, readTheme } from "./theme.js";

// Before the first render, so a chosen theme does not flash. No inline script can do this: the CSP forbids one.
applyTheme(readTheme());

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
