import type { ReactNode } from 'react';
import { Navigation, CopyrightYear } from './navigation';
import { demo, email } from '../content/home';
import './globals.css';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">Skip to content</a>
        <header>
          <div className="row">
            <a className="brand" href="/">Mira</a>
            <Navigation />
            <a className="button" href={demo}>Request a Demo</a>
          </div>
        </header>
        <main id="main" tabIndex={-1}>{children}</main>
        <footer>
          <div className="row">
            <div>
              <a className="brand" href="/">Mira</a>
              <p>AI-powered receptionist services for Canadian businesses.</p>
              <small>© <CopyrightYear year={new Date().getUTCFullYear()} /> Mira. All rights reserved.</small>
            </div>
            <nav aria-label="Product">
              <strong>Product</strong>
              <a href="/#features">Features</a>
              <a href="/#how-it-works">How It Works</a>
              <a href="/#faq">Frequently Asked Questions</a>
            </nav>
            <nav aria-label="Support">
              <strong>Support</strong>
              <a href="/#contact">Contact Us</a>
              <a href={`mailto:${email}`}>{email}</a>
            </nav>
            <nav aria-label="Legal">
              <strong>Legal</strong>
              <a href="/privacy">Privacy Policy</a>
              <a href="/terms">Terms of Service</a>
            </nav>
          </div>
        </footer>
      </body>
    </html>
  );
}
