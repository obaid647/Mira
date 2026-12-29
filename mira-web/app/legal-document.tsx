import type { ReactNode } from 'react';

export function LegalDocument({ title, updated, children }: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  return (
    <article>
      <h1>{title}</h1>
      <p>Effective date: <time dateTime="2026-12-29">December 29, 2026</time><br />
        Last updated: <time dateTime={updated}>{new Date(updated).toLocaleDateString('en-CA', {
          dateStyle: 'long', timeZone: 'UTC',
        })}</time>
      </p>
      {children}
    </article>
  );
}
