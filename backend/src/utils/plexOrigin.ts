export function plexOrigin(value: string): string {
  if (typeof value !== 'string' || !value || /[\\\s?#@]/.test(value)) {
    throw new Error('Invalid Plex address');
  }
  const url = new URL(value.includes('://') ? value : `http://${value}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.port === '0') {
    throw new Error('Expected an HTTP or HTTPS Plex origin');
  }
  if (url.protocol === 'http:' && !url.port && !/:80\/?$/.test(value)) url.port = '32400';
  if (url.protocol === 'http:' && !url.port) return `http://${url.hostname}:80`;
  return url.origin;
}

// Only return a server-controlled origin, never the address supplied in an HTTP request.
export function allowedPlexOrigin(requested: unknown, saved?: string): string | undefined {
  if (typeof requested !== 'string') return undefined;
  try {
    const target = plexOrigin(requested);
    const permitted = (process.env.PLEX_ALLOWED_ORIGINS || 'http://plex:32400,http://localhost:32400')
      .split(',').map(value => plexOrigin(value.trim()));
    if (saved) permitted.push(plexOrigin(saved));
    return permitted.find(origin => origin === target);
  } catch {
    return undefined;
  }
}
