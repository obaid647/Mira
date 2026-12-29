import type { Metadata } from 'next';

export function pageMetadata(path: string, title: string, description: string): Metadata {
  const origin = process.env.PUBLIC_SITE_ORIGIN;
  const metadata: Metadata = { title, description: description || undefined };
  if (origin) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin.replace(/\/$/, '')) {
      throw new Error('PUBLIC_SITE_ORIGIN must be an HTTPS origin without a path.');
    }
    metadata.alternates = { canonical: new URL(path, url) };
  }
  return metadata;
}
