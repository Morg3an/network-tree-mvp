/**
 * Dev/demo tooling switch (Phase 5). The persona switcher and the demo
 * quick-login buttons exist only in a dev server (`import.meta.env.DEV`) or a
 * build made for a mock-data demo (`VITE_USE_MOCK_DATA=true`). Both are
 * build-time constants, so a live production build drops that UI from the
 * bundle. The database and gateway never trust this flag: it hides UI only.
 */
export const DEV_TOOLS_ENABLED: boolean =
  import.meta.env.DEV || import.meta.env.VITE_USE_MOCK_DATA === "true";
