import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import {
  createIsomorphicFn,
  getGlobalStartContext,
} from "@tanstack/react-start";
import { routeTree } from "./routeTree.gen";

/**
 * CSP nonce of the current request (`src/server.ts` puts it into the start
 * context). TanStack Start stamps it on every script it renders and emits
 * `<meta property="csp-nonce">`, which the client reads back for scripts
 * it inserts after hydration.
 */
const getCspNonce = createIsomorphicFn()
  .server((): string | undefined => {
    try {
      const ctx = getGlobalStartContext() as { nonce?: unknown } | undefined;
      return typeof ctx?.nonce === "string" ? ctx.nonce : undefined;
    } catch {
      return undefined;
    }
  })
  .client(
    (): string | undefined =>
      document
        .querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')
        ?.getAttribute("content") ?? undefined,
  );

export const getRouter = () => {
  const queryClient = new QueryClient();
  const nonce = getCspNonce();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
    ...(nonce ? { ssr: { nonce } } : {}),
  });

  return router;
};
