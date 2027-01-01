export function parseAllowedOrigins(frontendOrigin: string): string[] {
  const parts = frontendOrigin
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const normalized = new Set<string>();
  for (const part of parts) {
    try {
      const url = new URL(part);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        normalized.add(url.origin);
      }
    } catch {
      // Ignore malformed entries
    }
  }

  return [...normalized];
}

export function extractOrigin(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }
  try {
    const url = new URL(headerValue);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function isOriginAllowed(
  headerValue: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  const origin = extractOrigin(headerValue);
  if (!origin) {
    return false;
  }
  return allowedOrigins.includes(origin);
}
