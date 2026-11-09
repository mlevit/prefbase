import { admin } from "../api.js";
import { s } from "../strings.js";
import { TokensPanel } from "./TokensPanel.js";

/** The project tokens that apps use on /api/v1. */
export function TokensTab({ projectKey }: { projectKey: string }) {
  return (
    <>
      <p className="text-sm leading-6 text-muted">{s.tokens.intro}</p>
      <TokensPanel
        listPath={admin.tokensPath(projectKey)}
        withScope
        canCreate
        create={({ name, scope }) => admin.createToken(projectKey, { name, scope })}
        revoke={(id) => admin.revokeToken(projectKey, id)}
        text={{ newLabel: s.tokens.new, sheetTitle: s.tokens.sheetTitle, sheetDescription: s.tokens.sheetDescription, emptyBody: s.tokens.emptyBody }}
      />
    </>
  );
}
