'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

const links = [
  ['/', 'Home'],
  ['/#features', 'Features'],
  ['/#how-it-works', 'How It Works'],
  ['/#contact', 'Contact'],
];

export function Navigation() {
  const pathname = usePathname();
  return (
    <nav aria-label="Primary">
      {links.map(([href, label]) => (
        <a key={href} href={href} aria-current={pathname === href ? 'page' : undefined}>
          {label}
        </a>
      ))}
    </nav>
  );
}

export function CopyrightYear({ year }: { year: number }) {
  const [current, setCurrent] = useState(year);
  useEffect(() => setCurrent(new Date().getUTCFullYear()), []);
  return <>{current}</>;
}
