// Which address a copied link points at.
//
// Without a preview worker, "Copy link" copies the app's own address (?c=... on the static
// site). With VITE_SHARE_ORIGIN set to the riglab-og worker, it copies the worker's address
// instead. That page carries the Open Graph tags (a picture of the ground, the numbers) so a
// pasted link unfolds into a card in chat and social apps, and then sends the reader on to the
// app. See worker-og/README.md.

/** The preview worker, without a trailing slash, or "" when none is set up. */
export const SHARE_ORIGIN: string = (import.meta.env.VITE_SHARE_ORIGIN ?? "").trim().replace(/\/+$/, "");

export type ShareRoute = "challenge" | "compare";

/** Pure form of shareHref, so a test can give it an origin. */
export function shareHrefFor(origin: string, route: ShareRoute, query: string, appUrl: string): string {
  if (!origin || !/^https?:\/\//.test(origin)) return appUrl;
  return `${origin.replace(/\/+$/, "")}/s/${route}${query}`;
}

/** The link to copy: the preview worker's when one is configured, otherwise the app's own. */
export function shareHref(route: ShareRoute, query: string, appUrl: string): string {
  return shareHrefFor(SHARE_ORIGIN, route, query, appUrl);
}
