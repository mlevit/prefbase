import { admin } from "../api.js";
import { PageHeader } from "../components/Layout.js";
import { useMe } from "../session.js";
import { s } from "../strings.js";
import { TokensPanel } from "./TokensPanel.js";

/**
 * Admin tokens for the CLI. The server makes one only for a session or a proxy admin, never for another token. The
 * functions scope is off unless the admin ticks it.
 */
export function AdminTokensScreen() {
  const me = useMe();
  return (
    <>
      <title>{`${s.adminTokens.title} · ${s.app.name}`}</title>
      <PageHeader title={s.adminTokens.title} intro={s.adminTokens.intro} />
      <TokensPanel
        listPath={admin.adminTokensPath}
        withScope={false}
        withFunctions
        canCreate={me.method !== "token"}
        create={({ name, functions }) => admin.createAdminToken({ name, functions })}
        revoke={(id) => admin.revokeAdminToken(id)}
        text={{
          newLabel: s.adminTokens.new,
          sheetTitle: s.adminTokens.sheetTitle,
          sheetDescription: s.adminTokens.sheetDescription,
          emptyBody: s.adminTokens.emptyBody,
          cannotCreate: s.adminTokens.onlyInSession,
        }}
      />
    </>
  );
}
