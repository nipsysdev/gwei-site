export function urlOf(input: URL | Request | string): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}
